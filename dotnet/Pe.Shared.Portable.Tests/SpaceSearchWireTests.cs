using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     What a snapshot records of its searched boxes: one <see cref="SpaceSearch" /> per capture, each omission once. Dense
///     MEP systems search one padded box per focus member, and those boxes overlap in one ceiling plenum, so per-box omission
///     lists (even scoped to the box) repeated each omission once per overlapping box: Walden EX 37 15×, Cleremont SA 19 12×,
///     SA 2 25×. Chadds SA 7's overview wrote 41.4 MB and Cleremont SA 19 + SA 2 on one basis 46.8 MB, past the runner's
///     32 MiB frame (HTTP 502). These proofs model both and hold the search records to the exact verdicts the per-box
///     lists gave.
/// </summary>
[TestFixture]
public sealed class SpaceSearchWireTests {
    private const string Host = "0f8a2c4e-6b1d-4e3f-9a7c-5d2e8b1f3a60-host-model";
    private static readonly Placement HostPlacement = new(Host, null);
    private static readonly Placement LinkPlacement = new(Host, "7c3e9a1f-2b4d-4f6a-8e0c-1d5b7a9f3e21-000a1b2c");
    private static readonly DocumentOpenFence Fence = new("inc-search", "open-search", 0);
    private static readonly DateTime T0 = new(2026, 12, 18, 9, 0, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly SpaceCaptureRules OverviewRules =
        new([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: false);
    private static readonly SpaceCaptureRules MeshRules =
        new([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: true);

    private const string LinkKey = "a41c7e2b-9d3f-4b6a-8c1e-0f5d2a7b9e34-architecture-model";

    /// <summary>The host and one loaded architectural link, both read at this opening.</summary>
    private static EvidenceBasis Basis() => new(Host, Fence, 1, [
        new SourceObservation(HostPlacement, Host,
            new SourceRevision(RevisionKind.Observed, 1, "v1", null, Fence, new DocumentBasisRef(Host, Host, Fence, 1)),
            Identity, SceneSourceState.Loaded, ""),
        new SourceObservation(LinkPlacement, LinkKey,
            new SourceRevision(RevisionKind.Observed, 4, "v4", null, LinkFence, new DocumentBasisRef(LinkKey, LinkKey, LinkFence, 4)),
            Identity, SceneSourceState.Loaded, "")
    ]);
    private static readonly DocumentOpenFence LinkFence = new("inc-link", "open-link", 0);

    /// <summary>A Revit UniqueId: an episode GUID and an element id, 45 characters.</summary>
    private static string Uid(int system, int i) => $"3f2a9c1e-7b4d-4e8a-9c6f-{system:x4}a1b2c3d4-{i:x8}";

    private static readonly CoverageReason[] BoundedReasons =
        [CoverageReason.Approximate, CoverageReason.Approximate, CoverageReason.FailedGeometry, CoverageReason.Deferred];

    /// <summary>
    ///     One system in a ceiling plenum: <paramref name="members" /> focus boxes, each a duct run padded by the context
    ///     padding, scattered so neighbours overlap, and <paramref name="elements" /> context elements in the same plenum, half
    ///     of them in the architectural link. Every element is drawn approximately, failed or deferred, so each is a bounded
    ///     omission. Coordinates are full-precision host feet, as Revit reports them.
    /// </summary>
    private static (Aabb[] Members, Omission[] Omissions, PlacedElementRef[] Elements) Plenum(
        int system, int members, int elements, double width, double depth, double reach, int seed
    ) {
        var random = new Random(seed);
        double At(double max) => random.NextDouble() * max;
        var boxes = Enumerable.Range(0, members).Select(_ => {
            var (x, y) = (At(width), At(depth));
            return new Aabb(x - reach, y - reach, 9 - reach / 4, x + reach + At(12), y + reach + At(3), 12 + reach / 4);
        }).ToArray();
        var omissions = new Omission[elements];
        var refs = new PlacedElementRef[elements];
        for (var i = 0; i < elements; i++) {
            var (x, y, z) = (At(width), At(depth), 9 + At(3));
            var box = new Aabb(x, y, z, x + 0.5 + At(8), y + 0.5 + At(1.5), z + 0.5 + At(1));
            var reason = BoundedReasons[i % BoundedReasons.Length];
            omissions[i] = new Omission(i % 2 == 0 ? HostPlacement : LinkPlacement, Uid(system, i), reason, box);
            refs[i] = new PlacedElementRef(500_000 + system * 10_000 + i, Uid(system, i), null,
                reason switch {
                    CoverageReason.Approximate => AcquisitionOutcome.Approximate,
                    CoverageReason.Deferred => AcquisitionOutcome.Deferred,
                    _ => AcquisitionOutcome.Failed
                },
                reason == CoverageReason.Approximate ? AcquisitionReason.Unsupported : AcquisitionReason.GeometryRead, box, "Ducts");
        }
        return (boxes, omissions, refs);
    }

    private static SpaceObservationSnapshot Snapshot(string id, IReadOnlyList<SpaceSearch> searches, IReadOnlyList<PlacedElementRef> elements) =>
        new(SpaceReplayProtocol.SchemaVersion, id, T0, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, Basis(),
            searches,
            searches.SelectMany(s => s.Omissions).Where(o => o.SubjectUniqueId is not null)
                .Select(o => new CoverageGap(o.Placement, o.SubjectUniqueId, o.Reason, 1)).Distinct().ToArray(),
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, elements.Where((_, i) => i % 2 == 0).ToArray()),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, LinkPlacement, LinkKey, elements.Where((_, i) => i % 2 == 1).ToArray())
            ], []);

    /// <summary>
    ///     The exact bytes the per-box shape wrote for this request: the same JSON with each snapshot's searches replaced by
    ///     its searched boxes, every box with its own scoped omission list.
    /// </summary>
    private static long PerBoxBytes(object value) {
        var serializer = JsonSerializer.Create(SpaceReplayProtocol.CreateJsonSettings());
        var json = JToken.FromObject(value, serializer);
        var snapshots = json["searches"] is not null
            ? [(JObject)json]
            : new[] { json["snapshot"] }.Concat(json["additionalSnapshots"] ?? new JArray()).OfType<JObject>().ToArray();
        foreach (var snapshot in snapshots) {
            var searches = snapshot["searches"]!.ToObject<SpaceSearch[]>(serializer)!;
            snapshot.Remove("searches");
            snapshot["searchedBoxes"] = JToken.FromObject(searches.SelectMany(s => s.SearchedBoxes()).ToArray(), serializer);
        }
        return JsonBytes(json);
    }

    private static long Occurrences(SpaceObservationSnapshot snapshot) => snapshot.SearchedBoxes().Sum(b => (long)b.Omissions.Count);

    [Test]
    public void ChaddsFiveHundredOneOverlappingMemberBoxesStayFarUnderTheFrame() {
        // Chadds SA 7 overview: 501 focus members in one plenum, ~3,000 bounded approximate, failed or deferred elements.
        var (members, omissions, elements) = Plenum(7, 501, 3_000, width: 270, depth: 105, reach: 20, seed: 7);
        var search = new SpaceSearch(members, SpaceDetail.Outline, OverviewRules, omissions);
        var snapshot = Snapshot("obs-chadds-sa7", [search], elements);
        var request = new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, SceneQuestion());

        var (before, after) = (PerBoxBytes(request), JsonBytes(request));
        TestContext.WriteLine($"Chadds SA 7: {members.Length} boxes, {omissions.Length} omissions, {Occurrences(snapshot)} per-box occurrences");
        TestContext.WriteLine($"  request per-box {before} bytes ({before / 1048576.0:F2} MiB) -> searches {after} bytes ({after / 1048576.0:F2} MiB)");
        Assert.That(before, Is.GreaterThan(SpaceReplayProtocol.MaxJsonBytes), "The fixture reproduces the 502.");
        Assert.That(JsonBytes(snapshot), Is.LessThan(3L * 1024 * 1024));
        Assert.That(after, Is.LessThan(3L * 1024 * 1024));
    }

    [Test]
    public void CleremontSystemSwitchTravelsInOneFrame() {
        // Cleremont SA 19 overview (93 boxes, 2,769 elements, 33,082 per-box occurrences live), SA 2 overview (53 boxes,
        // 1,448 elements, 35,725 live) and SA 19 detailed (3,358 elements, nothing omitted) at one basis: what a system
        // switch sends in one request.
        var (sa19Members, sa19Omissions, sa19Elements) = Plenum(19, 93, 2_769, width: 150, depth: 80, reach: 18, seed: 19);
        var (sa2Members, sa2Omissions, sa2Elements) = Plenum(2, 53, 1_448, width: 70, depth: 45, reach: 22, seed: 2);
        var sa19 = Snapshot("obs-sa19-overview", [new SpaceSearch(sa19Members, SpaceDetail.Outline, OverviewRules, sa19Omissions)], sa19Elements);
        var sa2 = Snapshot("obs-sa2-overview", [new SpaceSearch(sa2Members, SpaceDetail.Outline, OverviewRules, sa2Omissions)], sa2Elements);
        var detailedElements = Enumerable.Range(0, 3_358).Select(i => new PlacedElementRef(900_000 + i, Uid(1919, i), null,
            AcquisitionOutcome.Empty, AcquisitionReason.None, new Aabb(i % 300, i % 120, 9, i % 300 + 2, i % 120 + 1, 10), "Ducts")).ToArray();
        var detailed = Snapshot("obs-sa19-detailed", [new SpaceSearch(sa19Members, SpaceDetail.Mesh, MeshRules, [])], detailedElements);

        var request = new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, sa19, SceneQuestion(), AdditionalSnapshots: [sa2, detailed]);
        var (before, after) = (PerBoxBytes(request), JsonBytes(request));
        foreach (var s in new[] { sa19, sa2, detailed })
            TestContext.WriteLine($"{s.ObservationId}: {Occurrences(s)} per-box occurrences, snapshot per-box {PerBoxBytes(s) / 1048576.0:F2} MiB -> searches {JsonBytes(s) / 1048576.0:F2} MiB");
        TestContext.WriteLine($"Request: per-box {before} bytes ({before / 1048576.0:F2} MiB) -> searches {after} bytes ({after / 1048576.0:F2} MiB)");
        // The live switch also carried a radius capture (46.8 MB in all); these three alone fill most of the 32 MiB frame.
        Assert.That(before, Is.GreaterThan(SpaceReplayProtocol.MaxJsonBytes * 3 / 4), "The fixture reproduces the per-box growth.");
        Assert.That(after, Is.LessThan(10L * 1024 * 1024));
        Assert.That(JsonBytes(sa19), Is.LessThan(3L * 1024 * 1024));
        Assert.That(JsonBytes(sa2), Is.LessThan(3L * 1024 * 1024));

        var composed = SpaceReplay.Compose([sa19, sa2, detailed]);
        Assert.That(composed.Gap, Is.Null);
        Assert.That(composed.Snapshot!.Searches, Has.Count.EqualTo(3), "Each capture keeps its own search.");
        Assert.That(composed.Snapshot.SearchedBoxes(), Has.Count.EqualTo(sa19Members.Length * 2 + sa2Members.Length));
    }

    /// <summary>
    ///     Exact equivalence: over overlapping boxes, every omission reason (global, unbounded, bounded), two captures at
    ///     one basis, single- and multi-box asks, and strict and disclosed asks, the search records read back from JSON and
    ///     composed give the very verdict, gap, disclosed omissions, detail exactness and contributing boxes that the per-box
    ///     lists they replace gave. One capture's omission never withholds another capture's box.
    /// </summary>
    [Test]
    public void SearchRecordsGiveExactlyThePerBoxVerdicts() {
        var random = new Random(20261218);
        double Next(double max) => Math.Round(random.NextDouble() * max, 1);
        Aabb RandomBox(double maxSize) {
            var (x, y, z) = (Next(60), Next(30), Next(10));
            return new Aabb(x, y, z, x + 0.5 + Next(maxSize), y + 0.5 + Next(maxSize), z + 0.5 + Next(maxSize / 2));
        }
        Omission RandomOmission(int i) {
            var reason = (i % 7) switch {
                0 => CoverageReason.Deferred, 1 or 2 => CoverageReason.Approximate, 3 => CoverageReason.FailedGeometry,
                4 => CoverageReason.PartialGeometry, 5 => CoverageReason.Nested, _ => CoverageReason.SourceUnread
            };
            var placement = reason == CoverageReason.SourceUnread ? LinkPlacement : HostPlacement;
            // Global reasons are rare in a real capture; keep most trials free of them so bounded scoping is exercised.
            if (reason is CoverageReason.PartialGeometry or CoverageReason.Nested or CoverageReason.SourceUnread && random.Next(4) != 0)
                reason = CoverageReason.Approximate;
            return new Omission(placement, i % 11 == 10 ? null : Uid(0, i), reason, i % 9 == 8 ? null : RandomBox(4));
        }
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        SpaceObservationSnapshot RoundTrip(SpaceObservationSnapshot s) =>
            JsonConvert.DeserializeObject<SpaceObservationSnapshot>(JsonConvert.SerializeObject(s, settings), settings)!;

        var basis = Basis();
        var compared = 0;
        for (var trial = 0; trial < 150; trial++) {
            var membersA = Enumerable.Range(0, 4 + random.Next(16)).Select(_ => RandomBox(25)).ToArray();
            var membersB = Enumerable.Range(0, 1 + random.Next(6)).Select(_ => RandomBox(25)).ToArray();
            var omissionsA = Enumerable.Range(0, random.Next(14)).Select(RandomOmission).ToArray();
            var omissionsB = Enumerable.Range(100, random.Next(6)).Select(RandomOmission).ToArray();
            var (detailA, rulesA) = random.Next(2) == 0 ? (SpaceDetail.Outline, OverviewRules) : (SpaceDetail.Mesh, MeshRules);
            var (detailB, rulesB) = random.Next(2) == 0 ? (SpaceDetail.Outline, OverviewRules) : (SpaceDetail.Mesh, MeshRules);

            // What the per-box wire carried and Compose concatenated: each capture's boxes with their scoped lists.
            var perBox = SpaceCoverage.SearchedBoxes(membersA, detailA, rulesA, omissionsA)
                .Concat(SpaceCoverage.SearchedBoxes(membersB, detailB, rulesB, omissionsB)).ToArray();
            var snapA = RoundTrip(Snapshot("obs-a", [new SpaceSearch(membersA, detailA, rulesA, omissionsA)], []));
            var snapB = RoundTrip(Snapshot("obs-b", [new SpaceSearch(membersB, detailB, rulesB, omissionsB)], []));
            var composed = SpaceReplay.Compose([snapA, snapB]);
            Assert.That(composed.Gap, Is.Null);
            var searched = RoundTrip(composed.Snapshot!).SearchedBoxes();
            Assert.That(searched.Select(Describe), Is.EqualTo(perBox.Select(Describe)), $"trial {trial}: resolved boxes");

            for (var ask = 0; ask < 20; ask++) {
                IReadOnlyList<Aabb> asked = ask % 4 == 3 ? [RandomBox(4), RandomBox(4)] : [RandomBox(8)];
                foreach (var detail in new[] { SpaceDetail.Outline, SpaceDetail.Mesh })
                foreach (var disclosed in new[] { false, true }) {
                    var rules = detail == SpaceDetail.Outline ? OverviewRules : MeshRules;
                    var question = new CoverageAsk(basis, asked[0], detail, rules, asked, disclosed);
                    var want = SpaceCoverage.Cover(basis, perBox, question);
                    var got = SpaceCoverage.Cover(basis, searched, question);
                    var context = $"trial {trial} ask {string.Join(" ", asked)} detail {detail} disclosed {disclosed}";
                    Assert.That(got.Gap, Is.EqualTo(want.Gap), context);
                    Assert.That(got.IsCovered, Is.EqualTo(want.IsCovered), context);
                    if (want.Covered is not { } w) continue;
                    var g = got.Covered!;
                    Assert.That(g.DisclosedOmissions, Is.EqualTo(w.DisclosedOmissions), context);
                    Assert.That(g.ExactDetail, Is.EqualTo(w.ExactDetail), context);
                    Assert.That(g.Box, Is.EqualTo(w.Box), context);
                    Assert.That(g.Contributing.Select(Describe), Is.EqualTo(w.Contributing.Select(Describe)), context);
                    compared++;
                }
            }
        }
        Assert.That(compared, Is.GreaterThan(500), "The property covered many proven asks, not only gaps.");
    }

    [Test]
    public void ASearchWithoutAValidBoxIsRefusedAsInvalidEvidence() {
        var empty = Snapshot("obs-empty", [new SpaceSearch([], SpaceDetail.Mesh, MeshRules, [])], []);
        var inverted = Snapshot("obs-inverted", [new SpaceSearch([new Aabb(5, 5, 5, 1, 1, 1)], SpaceDetail.Mesh, MeshRules, [])], []);
        foreach (var snapshot in new[] { empty, inverted }) {
            var replay = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, SceneQuestion()),
                new Dictionary<string, byte[]>());
            Assert.That(replay.Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), snapshot.ObservationId);
            Assert.That(SpaceReplay.Compose([snapshot, snapshot with { ObservationId = "other" }]).Gap?.Kind,
                Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), snapshot.ObservationId);
        }
    }

    /// <summary>
    ///     The integrity hold's probe: a deferred duct at (4,4,4)..(6,6,6) inside a searched [0,20]³, recorded as a coverage
    ///     gap, a matching omission and a placed element, under a 1 ft sweep from (3,5,5) to (7,5,5). Valid bounds and unknown
    ///     extent leave it omitted. Inverted, coordinate-less (<c>{}</c>), NaN or infinite bounds on the omission, the placed
    ///     element or both once read as "outside the ask" and certified it clear; each is now refused as invalid evidence,
    ///     alone or composed. Through JSON, as the runner reads it.
    /// </summary>
    [Test]
    public void MalformedOmissionOrPlacedBoundsNeverCertifyClearance() {
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var (snapshot, question) = DeferredDuctWorld();
        var request = JObject.FromObject(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, question),
            JsonSerializer.Create(settings));
        SpaceReplayResponse Run(string? omissionBox, string? placedBox, bool composed = false) {
            var json = (JObject)request.DeepClone();
            var snap = (JObject)json["snapshot"]!;
            if (omissionBox is not null) snap["searches"]![0]!["omissions"]![0]!["box"] = JToken.Parse(omissionBox);
            if (placedBox is not null) snap["sources"]![0]!["elements"]![0]!["hostBox"] = JToken.Parse(placedBox);
            if (composed) {
                var other = (JObject)snap.DeepClone();
                other["observationId"] = "obs-deferred-again";
                json["additionalSnapshots"] = new JArray(other);
            }
            return SpaceReplay.ExecuteJson(json.ToString(), new Dictionary<string, byte[]>());
        }

        foreach (var composed in new[] { false, true }) {
            Assert.That(Run(null, null, composed).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), "valid bounds");
            Assert.That(Run("null", null, composed).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), "unknown omission extent");
            var malformed = new[] {
                """{"minX":9,"minY":4,"minZ":4,"maxX":2,"maxY":6,"maxZ":6}""",
                "{}",
                """{"minX":4,"minY":4,"minZ":4,"maxX":6,"maxY":6}""",
                """{"minX":"NaN","minY":4,"minZ":4,"maxX":6,"maxY":6,"maxZ":6}""",
                """{"minX":4,"minY":4,"minZ":4,"maxX":"Infinity","maxY":6,"maxZ":6}"""
            };
            foreach (var box in malformed)
            foreach (var (omission, placed, where) in new[] { (box, (string?)null, "omission"), (null, box, "placed"), (box, box, "both") }) {
                var replay = Run(omission, placed, composed);
                var context = $"{where} {box} composed={composed}";
                Assert.That(replay.Status, Is.EqualTo(SpaceReplayStatus.Gap), context);
                Assert.That(replay.Clearance, Is.Null, context);
                Assert.That(replay.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), context);
            }
        }
    }

    /// <summary>
    ///     A single snapshot composes to itself only when replay and n-way composition would accept it: empty, inverted, NaN
    ///     or infinite searched boxes, malformed omission or placed extents, incomplete rules, null entries, undefined enums
    ///     and missing coverage, sources or frame are refused as invalid evidence, never a crash.
    /// </summary>
    [Test]
    public void SingletonCompositionRefusesWhatReplayRefuses() {
        var (good, question) = DeferredDuctWorld();
        var search = good.Searches[0];
        var rules = search.Rules;
        var element = good.Sources[0].Elements[0];
        SpaceObservationSnapshot WithSearch(SpaceSearch s) => good with { Searches = [s] };
        SpaceObservationSnapshot WithElement(PlacedElementRef e) =>
            good with { Sources = [good.Sources[0] with { Elements = [e] }] };
        var cases = new (string Name, SpaceObservationSnapshot Snapshot)[] {
            ("empty boxes", WithSearch(search with { Boxes = [] })),
            ("inverted box", WithSearch(search with { Boxes = [new Aabb(9, 0, 0, 2, 20, 20)] })),
            ("NaN box", WithSearch(search with { Boxes = [new Aabb(double.NaN, 0, 0, 20, 20, 20)] })),
            ("infinite box", WithSearch(search with { Boxes = [new Aabb(0, 0, 0, double.PositiveInfinity, 20, 20)] })),
            ("undefined detail", WithSearch(search with { Detail = (SpaceDetail)99 })),
            ("null rules", WithSearch(search with { Rules = null! })),
            ("null rule categories", WithSearch(search with { Rules = rules with { Categories = null! } })),
            ("null rule category entry", WithSearch(search with { Rules = rules with { Categories = [null!] } })),
            ("null rule kinds", WithSearch(search with { Rules = rules with { Kinds = null! } })),
            ("undefined rule kind", WithSearch(search with { Rules = rules with { Kinds = [(PrimKind)42] } })),
            ("null omission entry", WithSearch(search with { Omissions = [null!] })),
            ("inverted omission", WithSearch(search with { Omissions = [search.Omissions[0] with { Box = new Aabb(9, 4, 4, 2, 6, 6) }] })),
            ("NaN omission", WithSearch(search with { Omissions = [search.Omissions[0] with { Box = new Aabb(double.NaN, 4, 4, 6, 6, 6) }] })),
            ("undefined omission reason", WithSearch(search with { Omissions = [search.Omissions[0] with { Reason = (CoverageReason)77 }] })),
            ("inverted placed bounds", WithElement(element with { HostBox = new Aabb(9, 4, 4, 2, 6, 6) })),
            ("infinite placed bounds", WithElement(element with { HostBox = new Aabb(4, 4, 4, 6, 6, double.NegativeInfinity) })),
            ("null placed element", WithElement(null!)),
            ("null searches", good with { Searches = null! }),
            ("null search entry", good with { Searches = [null!] }),
            ("null coverage", good with { Coverage = null! }),
            ("null coverage entry", good with { Coverage = [null!] }),
            ("null sources", good with { Sources = null! }),
            ("other frame", good with { Frame = "model-ft" })
        };

        Assert.That(SpaceReplay.Compose([good]).Snapshot, Is.SameAs(good));
        foreach (var (name, snapshot) in cases) {
            var single = SpaceReplay.Compose([snapshot]);
            Assert.That(single.Snapshot, Is.Null, name);
            Assert.That(single.Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), name);
            Assert.That(SpaceReplay.Compose([good, snapshot]).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), name);
            Assert.That(SpaceReplay.Compose([snapshot, good]).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), name);
            var replay = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, question),
                new Dictionary<string, byte[]>());
            Assert.That(replay.Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), name);
        }
    }

    /// <summary>A null rule category on the wire is refused as invalid evidence, not a runner crash.</summary>
    [Test]
    public void NullRuleCategoriesOnTheWireAreInvalidEvidence() {
        var (snapshot, question) = DeferredDuctWorld();
        var json = JObject.FromObject(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, question),
            JsonSerializer.Create(SpaceReplayProtocol.CreateJsonSettings()));
        foreach (var categories in new[] { "null", "[null]" }) {
            var copy = (JObject)json.DeepClone();
            copy["snapshot"]!["searches"]![0]!["rules"]!["categories"] = JToken.Parse(categories);
            Assert.That(SpaceReplay.ExecuteJson(copy.ToString(), new Dictionary<string, byte[]>()).Gap?.Kind,
                Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), categories);
        }
    }

    /// <summary>A host-only capture of [0,20]³ holding one budget-deferred duct at (4,4,4)..(6,6,6), and a 1 ft sweep through it.</summary>
    private static (SpaceObservationSnapshot Snapshot, SpaceReplayQuestion Question) DeferredDuctWorld() {
        var ductBox = new Aabb(4, 4, 4, 6, 6, 6);
        var basis = new EvidenceBasis(Host, Fence, 1, [Basis().Sources[0]]);
        var rules = new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], []);
        var omission = new Omission(HostPlacement, "duct-deferred", CoverageReason.Deferred, ductBox);
        var snapshot = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "obs-deferred", T0,
            SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, basis,
            [new SpaceSearch([new Aabb(0, 0, 0, 20, 20, 20)], SpaceDetail.Mesh, rules, [omission])],
            [new CoverageGap(HostPlacement, "duct-deferred", CoverageReason.Deferred, 1)],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, [
                new PlacedElementRef(4001, "duct-deferred", null, AcquisitionOutcome.Deferred, AcquisitionReason.Budget, ductBox, "Ducts")
            ])], []);
        var question = new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
            Clearance: new SweepClearanceRequest([[3, 5, 5], [7, 5, 5]], 1, 1, 0));
        return (snapshot, question);
    }

    private static string Describe(SearchedBox box) =>
        $"{box.Box}|{box.Detail}|{box.Rules.AcquisitionRequested}|{string.Join(";", box.Omissions)}";

    private static SpaceReplayQuestion SceneQuestion() => new(SpaceReplayQuestionKind.Scene,
        Scene: new SceneReplayRequest([], 10, SceneContextRepresentation.Overview, Bounds: new Aabb(0, 0, 8, 40, 40, 13)));

    private static long JsonBytes(object value) {
        using var counter = new CountingStream();
        SpaceReplayProtocol.WriteJson(counter, value);
        return counter.Length;
    }

    private sealed class CountingStream : Stream {
        private long _length;
        public override long Length => this._length;
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Position { get => this._length; set => throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) => this._length += count;
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
    }
}
