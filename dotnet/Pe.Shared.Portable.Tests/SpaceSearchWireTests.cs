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
///     lists gave. Chadds SA 7 detailed then wrote each slice-budget deferral as a row, an omission and a gap (39.46 MB);
///     the deferral proofs hold one omission and one counted gap per placement to the per-element verdicts and counts.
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

    // ---- Chadds SA 7 detailed: a slice stop's deferrals, once per placement ----------------------------------------------

    /// <summary>Chadds SA 7 detailed discovers 35,657 elements: 7,302 in the host and 28,355 in the Global IFC link.</summary>
    private const int ChaddsDiscovered = 35_657;
    private const int ChaddsHost = 7_302;
    private const int SliceOneRead = 280;
    private const int SliceThirtyTwoRead = 9_000;

    /// <summary>The live overview snapshot after the omission dedup (window 7, seq=30): 5.44 MB.</summary>
    private const long ChaddsOverviewBytes = 5_440_000;

    /// <summary>One discovered element in SA 7's plenum: its placement, UniqueId and full-precision host box.</summary>
    private sealed record Discovered(Placement Placement, string UniqueId, long ElementId, Aabb Box);

    private static Discovered[] ChaddsElements() {
        var random = new Random(35_657);
        double At(double max) => random.NextDouble() * max;
        return Enumerable.Range(0, ChaddsDiscovered).Select(i => {
            var (x, y, z) = (At(270), At(105), 9 + At(3));
            return new Discovered(i % 5 == 0 && i / 5 < ChaddsHost ? HostPlacement : LinkPlacement, Uid(7, i), 2_000_000 + i,
                new Aabb(x, y, z, x + 0.5 + At(8), y + 0.5 + At(1.5), z + 0.5 + At(1)));
        }).ToArray();
    }

    /// <summary>
    ///     One SA 7 detailed slice as <c>Scene.Capture</c> records it: the first <paramref name="read" /> elements read (meshes
    ///     with a chunk each, or <paramref name="readAs" />), the rest deferred by the slice budget with their bounds known.
    ///     <paramref name="perElement" /> is the shape before this fix: one row, one omission and one coverage gap per deferred
    ///     element. Either way a stopped read adds the host-wide unknown-remainder deferral when nothing else is unbounded.
    /// </summary>
    private static SpaceObservationSnapshot DetailedSlice(
        string id, Aabb[] members, Discovered[] elements, int read, bool perElement,
        AcquisitionOutcome readAs = AcquisitionOutcome.Acquired
    ) {
        var refs = new List<PlacedElementRef>();
        var chunks = new List<GeometryChunkRef>();
        var omissions = new List<Omission>();
        var gaps = new List<CoverageGap>();
        for (var i = 0; i < elements.Length; i++) {
            var e = elements[i];
            if (i < read) {
                string? sha = null;
                if (readAs == AcquisitionOutcome.Acquired) {
                    sha = $"{i:x8}".PadLeft(64, 'c');
                    chunks.Add(new GeometryChunkRef(sha, 4_096 + i % 997, new ObservationKey(e.Placement == HostPlacement ? Host : LinkKey,
                        e.UniqueId, "6b2f0d1e-3c4a-4b5d-8e6f-7a8b9c0d1e2f", RepresentationKind.NativeMesh), "Duct Fittings",
                        GeometryCoordinatePrecision.Float32, 1, 12 + i % 300));
                }
                refs.Add(new PlacedElementRef(e.ElementId, e.UniqueId, sha, readAs,
                    readAs == AcquisitionOutcome.Approximate ? AcquisitionReason.Unsupported : AcquisitionReason.None, e.Box, "Duct Fittings", -2008010));
                if (readAs == AcquisitionOutcome.Approximate) {
                    omissions.Add(new Omission(e.Placement, e.UniqueId, CoverageReason.Approximate, e.Box));
                    gaps.Add(new CoverageGap(e.Placement, e.UniqueId, CoverageReason.Approximate, 1));
                }
                continue;
            }
            if (perElement)
                refs.Add(new PlacedElementRef(e.ElementId, e.UniqueId, null, AcquisitionOutcome.Deferred, AcquisitionReason.Budget,
                    e.Box, "Duct Fittings", -2008010));
            omissions.Add(new Omission(e.Placement, e.UniqueId, CoverageReason.Deferred, e.Box));
            gaps.Add(new CoverageGap(e.Placement, e.UniqueId, CoverageReason.Deferred, 1, perElement ? null : e.Box));
        }
        IReadOnlyList<Omission> recorded = perElement ? omissions : SpaceCoverage.CollapseDeferrals(omissions);
        if (read < elements.Length && !recorded.Any(o => o.Box is null)) {
            var remainder = new Omission(HostPlacement, null, CoverageReason.Deferred);
            recorded = perElement ? [.. recorded, remainder] : SpaceCoverage.CollapseDeferrals([.. recorded, remainder]);
        }
        var coverage = perElement ? gaps.Distinct().ToArray() : SpaceCoverage.CollapseDeferrals(gaps);
        return new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, id, T0, SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt, Basis(), [new SpaceSearch(members, SpaceDetail.Mesh, ChaddsMeshRules, recorded)], coverage,
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, refs.Where(r => elements[(int)(r.ElementId - 2_000_000)].Placement == HostPlacement).ToArray()),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, LinkPlacement, LinkKey, refs.Where(r => elements[(int)(r.ElementId - 2_000_000)].Placement == LinkPlacement).ToArray())
            ], chunks);
    }

    private static readonly SpaceCaptureRules ChaddsMeshRules =
        new([SourceKind.Host, SourceKind.RevitLink], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: true);
    private static readonly SpaceCaptureRules ChaddsOverviewRules = ChaddsMeshRules with { AcquisitionRequested = false };

    /// <summary>The overview the picture sends with every detailed ask: approximate boxes over the same members, at least as
    ///     large as the live 5.44 MB snapshot.</summary>
    private static SpaceObservationSnapshot ChaddsOverview(Aabb[] members, Discovered[] elements) {
        var approximate = elements.Take(4_700).ToArray();
        var snapshot = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "obs-chadds-sa7-overview", T0,
            SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, Basis(),
            [new SpaceSearch(members, SpaceDetail.Outline, ChaddsOverviewRules,
                approximate.Select(e => new Omission(e.Placement, e.UniqueId, CoverageReason.Approximate, e.Box)).ToArray())],
            approximate.Select(e => new CoverageGap(e.Placement, e.UniqueId, CoverageReason.Approximate, 1)).ToArray(),
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, Approximate(approximate.Where(e => e.Placement == HostPlacement))),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, LinkPlacement, LinkKey, Approximate(approximate.Where(e => e.Placement == LinkPlacement)))
            ], []);
        return snapshot;

        static PlacedElementRef[] Approximate(IEnumerable<Discovered> read) => read.Select(e => new PlacedElementRef(e.ElementId,
            e.UniqueId, null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported, e.Box, "Duct Fittings", -2008010,
            HeightRole.None, null, new SceneOrientedBox(
                [(e.Box.MinX + e.Box.MaxX) / 2, (e.Box.MinY + e.Box.MaxY) / 2, (e.Box.MinZ + e.Box.MaxZ) / 2], [1, 0, 0], [0, 1, 0], [0, 0, 1],
                [(e.Box.MaxX - e.Box.MinX) / 2, (e.Box.MaxY - e.Box.MinY) / 2, (e.Box.MaxZ - e.Box.MinZ) / 2], SceneBoxFrame.Bounds))).ToArray();
    }

    /// <summary>
    ///     Chadds SA 7 detailed (window 7, live R25): slice 1 read 280 of 35,657 elements and wrote each of the 35,377 it
    ///     deferred three times, as an element row, a bounded omission and a coverage gap: 39.46 MB, and 44.84 MB with the
    ///     overview in one replay frame, past the runner's 32 MiB. One deferral omission and one counted gap per placement
    ///     carry the same withholding and the same count, so slice 1 and slice 32 (9,000 read) both travel with the overview.
    /// </summary>
    [Test]
    public void ChaddsDetailedSlicesTravelWithTheOverviewInOneFrame() {
        var (members, _, _) = Plenum(7, 501, 0, width: 270, depth: 105, reach: 20, seed: 7);
        var elements = ChaddsElements();
        var overview = ChaddsOverview(members, elements);
        var overviewBytes = JsonBytes(overview);
        TestContext.WriteLine($"overview: {overviewBytes / 1048576.0:F2} MiB");
        Assert.That(overviewBytes, Is.GreaterThanOrEqualTo(ChaddsOverviewBytes), "The fixture's overview is at least the live one.");

        var perElementSliceOne = DetailedSlice("obs-sa7-slice-1-before", members, elements, SliceOneRead, perElement: true);
        var beforeSnapshot = JsonBytes(perElementSliceOne);
        var beforeRequest = JsonBytes(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, overview, SceneQuestion(),
            AdditionalSnapshots: [perElementSliceOne]));
        TestContext.WriteLine($"slice 1 per element: snapshot {beforeSnapshot / 1048576.0:F2} MiB, request {beforeRequest / 1048576.0:F2} MiB");
        Assert.That(beforeSnapshot, Is.GreaterThan(SpaceReplayProtocol.MaxJsonBytes), "The fixture reproduces the 39.46 MB slice.");
        Assert.That(beforeRequest, Is.GreaterThan(SpaceReplayProtocol.MaxJsonBytes), "The fixture reproduces the 502.");

        foreach (var (read, snapshotCap, requestCap) in new[] { (SliceOneRead, 1L, 8L), (SliceThirtyTwoRead, 8L, 15L) }) {
            var slice = DetailedSlice($"obs-sa7-read-{read}", members, elements, read, perElement: false);
            var request = new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, overview, SceneQuestion(), AdditionalSnapshots: [slice]);
            var (snapshotBytes, requestBytes) = (JsonBytes(slice), JsonBytes(request));
            TestContext.WriteLine($"{read} read + {ChaddsDiscovered - read} deferred: snapshot {snapshotBytes / 1048576.0:F2} MiB, " +
                $"sources {JsonBytes(slice.Sources) / 1048576.0:F2}, searches {JsonBytes(slice.Searches) / 1024.0:F1} KiB, " +
                $"coverage {JsonBytes(slice.Coverage)} B; overview + slice request {requestBytes / 1048576.0:F2} MiB");
            Assert.That(snapshotBytes, Is.LessThan(snapshotCap * 1024 * 1024), $"{read} read: snapshot");
            Assert.That(requestBytes, Is.LessThan(requestCap * 1024 * 1024), $"{read} read: overview + slice");
            Assert.That(JsonBytes(slice.Searches[0].Omissions), Is.LessThan(1024), "Deferrals are one omission per placement.");
            Assert.That(JsonBytes(slice.Coverage), Is.LessThan(1024), "Deferrals are one counted gap per placement.");
            Assert.That(slice.Sources.Sum(s => s.Elements.Count), Is.EqualTo(read), "Only what was read is an element row.");
            Assert.That(slice.Coverage.Sum(g => g.Count), Is.EqualTo(ChaddsDiscovered - read), "Every deferral is counted once.");
            Assert.That(SpaceReplay.SnapshotDefect(slice), Is.Null);
            Assert.That(SpaceReplay.Compose([overview, slice]).Gap, Is.Null);
        }
    }

    /// <summary>
    ///     Zero false clear against the per-element shape it replaces: over random captures with bounded deferrals and the
    ///     host-wide remainder, alone or composed with a complete capture of part of the region, strict sweeps through JSON
    ///     never answer where the per-element records withheld, and never clear a sweep that meets an element nobody read.
    /// </summary>
    [Test]
    public void CollapsedDeferralsNeverClearWhatPerElementDeferralsWithheld() {
        var random = new Random(20261218);
        double Next(double max) => Math.Round(random.NextDouble() * max, 2);
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        SpaceReplayResponse Run(SpaceObservationSnapshot a, SpaceObservationSnapshot? b, SpaceReplayQuestion question) =>
            SpaceReplay.ExecuteJson(JsonConvert.SerializeObject(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, a, question,
                AdditionalSnapshots: b is null ? null : [b]), settings), new Dictionary<string, byte[]>());

        int answered = 0, both = 0, coarser = 0;
        for (var trial = 0; trial < 300; trial++) {
            var members = Enumerable.Range(0, 1 + random.Next(4))
                .Select(_ => { var (x, y) = (Next(40), Next(20)); return new Aabb(x, y, 0, x + 5 + Next(20), y + 5 + Next(10), 10); }).ToArray();
            var elements = Enumerable.Range(0, 2 + random.Next(12)).Select(i => {
                var (x, y, z) = (Next(60), Next(30), Next(8));
                return new Discovered(i % 3 == 0 ? HostPlacement : LinkPlacement, Uid(trial, i), 2_000_000 + i,
                    new Aabb(x, y, z, x + 0.3 + Next(3), y + 0.3 + Next(3), z + 0.3 + Next(2)));
            }).ToArray();
            var read = random.Next(elements.Length);
            var before = DetailedSlice("obs-a", members, elements, read, perElement: true, AcquisitionOutcome.Empty);
            var after = DetailedSlice("obs-a", members, elements, read, perElement: false, AcquisitionOutcome.Empty);

            // A complete capture of part of the region: it read every element in its box, so it holds them all.
            SpaceObservationSnapshot? complete = null;
            Aabb? completeBox = null;
            if (random.Next(3) != 0) {
                var (x, y) = (Next(50), Next(25));
                completeBox = new Aabb(x, y, 0, x + 2 + Next(25), y + 2 + Next(12), 10);
                var inside = elements.Where(e => e.Box.Overlaps(completeBox.Value)).ToArray();
                complete = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "obs-b", T0.AddSeconds(1),
                    SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, Basis(),
                    [new SpaceSearch([completeBox.Value], SpaceDetail.Mesh, ChaddsMeshRules, [])], [],
                    [
                        new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, Rows(inside.Where(e => e.Placement == HostPlacement))),
                        new PlacedSourceSnapshot(1, SourceKind.RevitLink, LinkPlacement, LinkKey, Rows(inside.Where(e => e.Placement == LinkPlacement)))
                    ], []);
            }
            var unread = elements.Skip(read).Where(e => completeBox is not { } cb || !e.Box.Overlaps(cb)).ToArray();

            for (var ask = 0; ask < 12; ask++) {
                // Half the sweeps start inside the complete capture, where an answer is possible at all.
                var (x, y, z) = completeBox is { } within && ask % 2 == 0
                    ? (within.MinX + Next(within.MaxX - within.MinX), within.MinY + Next(within.MaxY - within.MinY), 1 + Next(8))
                    : (Next(60), Next(30), 1 + Next(8));
                double[][] path = [[x, y, z], [x + 0.5 + Next(ask % 2 == 0 ? 4 : 12), y, z]];
                var question = new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
                    Clearance: new SweepClearanceRequest(path, 0.5, 0.5, 0));
                var was = Run(before, complete, question);
                var now = Run(after, complete, question);
                var context = $"trial {trial} ask {ask} read {read}/{elements.Length} complete {completeBox}";
                if (now.Status == SpaceReplayStatus.Answered) {
                    answered++;
                    Assert.That(was.Status, Is.EqualTo(SpaceReplayStatus.Answered), $"{context}: answered where per-element withheld ({was.Gap?.Reason})");
                    Assert.That(now.Clearance!.Verdict, Is.EqualTo(was.Clearance!.Verdict), context);
                    var swept = new Aabb(path[0][0], y, z, path[1][0], y, z);
                    Assert.That(unread.Any(e => e.Box.Overlaps(swept)), Is.False, $"{context}: cleared through an unread element");
                } else {
                    Assert.That(now.Gap!.Kind, Is.Not.EqualTo(SpaceReplayGapKind.InvalidSnapshot), context);
                    if (was.Status == SpaceReplayStatus.Answered) coarser++;
                }
                if (was.Status == SpaceReplayStatus.Answered && now.Status == SpaceReplayStatus.Answered) both++;
            }
        }
        TestContext.WriteLine($"answered {answered}, both {both}, withheld only by the union {coarser}");
        Assert.That(answered, Is.GreaterThan(100), "The property covered many answered strict asks, not only gaps.");

        static PlacedElementRef[] Rows(IEnumerable<Discovered> read) => read.Select(e => new PlacedElementRef(e.ElementId, e.UniqueId,
            null, AcquisitionOutcome.Empty, AcquisitionReason.None, e.Box, "Duct Fittings")).ToArray();
    }

    /// <summary>
    ///     What the picture, Pea and the host's warm continuation read from a slice whose deferrals are one gap per placement:
    ///     every deferral is still counted (35,377 on slice 1, 26,657 on slice 32), the picture is incomplete for an acquisition
    ///     budget (the host continues it, never for an output budget), a strict ask through a deferred element is withheld,
    ///     and the complete slice that supersedes it composes clean.
    /// </summary>
    [Test]
    public void ChaddsDetailedSliceCountsEveryDeferralAndACompleteSliceSupersedesIt() {
        // One searched box over the whole plenum, so one picture asks for all of it.
        var bounds = new Aabb(-1, -1, 8, 280, 110, 14);
        Aabb[] members = [bounds];
        var elements = ChaddsElements();
        var scene = new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
            Scene: new SceneReplayRequest([], 10, SceneContextRepresentation.Meshes, Bounds: bounds));

        foreach (var read in new[] { SliceOneRead, SliceThirtyTwoRead }) {
            var deferred = ChaddsDiscovered - read;
            var slice = DetailedSlice($"obs-sa7-read-{read}", members, elements, read, perElement: false, AcquisitionOutcome.Approximate);
            var drawn = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, slice, scene), new Dictionary<string, byte[]>());
            Assert.That(drawn.Status, Is.EqualTo(SpaceReplayStatus.Answered), $"{drawn.Gap?.Kind} {drawn.Gap?.Reason}");
            var completeness = drawn.Scene!.Artifact.Scene.Completeness;
            Assert.That(completeness.Complete, Is.False);
            Assert.That(completeness.LimitReason, Is.EqualTo("acquisition-budget"), "Not an output budget: the host continues it.");
            Assert.That(completeness.DeferredCandidates, Is.EqualTo(deferred), "The picture says how many were deferred.");
            Assert.That(drawn.Scene.Omissions.Where(o => o.Reason == CoverageReason.Deferred).Sum(o => o.Count), Is.EqualTo(deferred),
                "Pea reads the same count in the answer's omissions.");
            Assert.That(drawn.Scene.Omissions.Where(o => o.Reason == CoverageReason.Deferred).Select(o => o.Placement),
                Is.EquivalentTo(new[] { HostPlacement, LinkPlacement }), "One counted gap per placement.");
            Assert.That(drawn.Scene.Artifact.Evidence.Summary.Coverage.Deferred, Is.EqualTo(deferred), "The evidence summary counts them too.");

            var through = elements[read + 1].Box;
            var strict = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, slice,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest(
                    [[through.MinX - 1, (through.MinY + through.MaxY) / 2, (through.MinZ + through.MaxZ) / 2],
                     [through.MaxX + 1, (through.MinY + through.MaxY) / 2, (through.MinZ + through.MaxZ) / 2]], 0.25, 0.25, 0))),
                new Dictionary<string, byte[]>());
            Assert.That(strict.Status, Is.EqualTo(SpaceReplayStatus.Gap));
            Assert.That(strict.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), "A strict ask through a deferred element is withheld.");
        }

        var partial = DetailedSlice("obs-sa7-slice-1", members, elements, SliceOneRead, perElement: false, AcquisitionOutcome.Approximate);
        var complete = DetailedSlice("obs-sa7-slice-33", members, elements, ChaddsDiscovered, perElement: false, AcquisitionOutcome.Approximate);
        Assert.That(complete.Coverage.Any(g => g.Reason == CoverageReason.Deferred), Is.False);
        var composed = SpaceReplay.Compose([partial, complete]);
        Assert.That(composed.Gap, Is.Null);
        Assert.That(composed.Snapshot!.Coverage.Any(g => g.Reason == CoverageReason.Deferred), Is.False,
            "A complete slice over the same boxes supersedes the partial one's deferrals.");
        var resumed = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed.Snapshot, scene),
            new Dictionary<string, byte[]>());
        Assert.That(resumed.Scene!.Artifact.Scene.Completeness.DeferredCandidates, Is.EqualTo(0));
        Assert.That(resumed.Scene.Omissions.Any(o => o.Reason == CoverageReason.Deferred), Is.False);
    }

    /// <summary>A deferral gap's extent and count are evidence: a malformed extent or an empty count is refused, alone or composed.</summary>
    [Test]
    public void MalformedDeferralGapsAreInvalidEvidence() {
        var (good, question) = DeferredDuctWorld();
        var gap = new CoverageGap(HostPlacement, null, CoverageReason.Deferred, 1, new Aabb(4, 4, 4, 6, 6, 6));
        Assert.That(SpaceReplay.SnapshotDefect(good with { Coverage = [gap] }), Is.Null);
        foreach (var (name, bad) in new[] {
            ("inverted", gap with { Box = new Aabb(9, 4, 4, 2, 6, 6) }),
            ("NaN", gap with { Box = new Aabb(double.NaN, 4, 4, 6, 6, 6) }),
            ("zero count", gap with { Count = 0 })
        }) {
            var snapshot = good with { Coverage = [bad] };
            Assert.That(SpaceReplay.Compose([snapshot]).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), name);
            Assert.That(SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, question),
                new Dictionary<string, byte[]>()).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), name);
        }
    }

    // ---- Integrity hold on the deferral fix: unpaired gaps, distinct counts, strict count tokens ---------------------------

    /// <summary>
    ///     The hold's probe: a mesh search over [0,20]³ with no element rows and one placement-wide deferral gap at [4,6]³ or
    ///     of unknown extent, host or loaded link, under a 1 ft sweep from (3,5,5) to (7,5,5). Without the matching omission
    ///     the snapshot contradicts itself and composition once let a clean capture of x=10..20 clear the gap (vacuously: no
    ///     searched box deferred), answering full-clear through the deferred duct. It is now refused, alone or composed in
    ///     either order. With the omission it stays withheld beside the disjoint capture and clears only under a clean
    ///     recapture of the deferring box.
    /// </summary>
    [Test]
    public void ADisjointCaptureNeverClearsAnUnpairedOrUnprovenDeferral() {
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var question = new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
            Clearance: new SweepClearanceRequest([[3, 5, 5], [7, 5, 5]], 1, 1, 0));
        SpaceReplayResponse Run(SpaceObservationSnapshot a, SpaceObservationSnapshot? b) =>
            SpaceReplay.ExecuteJson(JsonConvert.SerializeObject(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, a, question,
                AdditionalSnapshots: b is null ? null : [b]), settings), new Dictionary<string, byte[]>());
        SpaceObservationSnapshot Capture(string id, Aabb searched, IReadOnlyList<Omission> omissions, IReadOnlyList<CoverageGap> gaps) =>
            new(SpaceReplayProtocol.SchemaVersion, id, T0, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
                Basis(), [new SpaceSearch([searched], SpaceDetail.Mesh, ChaddsMeshRules, omissions)], gaps,
                [
                    new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, []),
                    new PlacedSourceSnapshot(1, SourceKind.RevitLink, LinkPlacement, LinkKey, [])
                ], []);
        var whole = new Aabb(0, 0, 0, 20, 20, 20);
        var disjoint = Capture("obs-clean-east", new Aabb(10, 0, 0, 20, 20, 20), [], []);
        var recapture = Capture("obs-clean-whole", whole, [], []);

        foreach (var placement in new[] { HostPlacement, LinkPlacement })
        foreach (var extent in new Aabb?[] { new Aabb(4, 4, 4, 6, 6, 6), null }) {
            var context = $"{(placement.LinkUniqueId is null ? "host" : "link")} extent={extent?.ToString() ?? "unknown"}";
            var gap = new CoverageGap(placement, null, CoverageReason.Deferred, 1, extent);
            var unpaired = Capture("obs-deferred", whole, [], [gap]);
            var paired = Capture("obs-deferred", whole, [new Omission(placement, null, CoverageReason.Deferred, extent)], [gap]);

            Assert.That(SpaceReplay.SnapshotDefect(unpaired), Does.Contain("none of its searches omits"), context);
            Assert.That(SpaceReplay.SnapshotDefect(paired), Is.Null, context);
            foreach (var (a, b, order) in new[] { (unpaired, (SpaceObservationSnapshot?)null, "alone"), (unpaired, disjoint, "first"), (disjoint, unpaired, "second") }) {
                var replay = Run(a, b);
                Assert.That(replay.Clearance, Is.Null, $"{context} unpaired {order}");
                Assert.That(replay.Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), $"{context} unpaired {order}");
            }
            Assert.That(Run(paired, null).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), $"{context} paired alone");
            foreach (var (a, b, order) in new[] { (paired, disjoint, "first"), (disjoint, paired, "second") }) {
                var composed = SpaceReplay.Compose([a, b]);
                Assert.That(composed.Snapshot!.Coverage, Is.EqualTo(new[] { gap }), $"{context} paired {order}: the gap stands");
                var replay = Run(a, b);
                Assert.That(replay.Clearance, Is.Null, $"{context} paired {order}");
                Assert.That(replay.Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), $"{context} paired {order}");
                var cleared = Run(b == disjoint ? paired : recapture, b == disjoint ? recapture : paired);
                Assert.That(cleared.Clearance?.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear),
                    $"{context} {order}: a clean recapture of the deferring box supersedes it ({cleared.Gap?.Kind} {cleared.Gap?.Reason})");
            }
        }
    }

    /// <summary>
    ///     Two distinct overview captures of one placement, both in focus, each deferring seven unbounded candidates, once
    ///     disclosed seven: value-equal gaps were deduplicated before summing, though equal counts never prove equal subjects.
    ///     They now disclose fourteen (eight and seven disclose fifteen); only the same observation repeated counts once.
    /// </summary>
    [Test]
    public void DistinctCapturesDeferringEqualCountsAddUp() {
        var (west, east) = (OverviewDeferral("obs-west", new Aabb(0, 0, 0, 10, 20, 12), 7), OverviewDeferral("obs-east", new Aabb(10, 0, 0, 20, 20, 12), 7));
        int Disclosed(SpaceObservationSnapshot a, params SpaceObservationSnapshot[] more) {
            // The picture asks for exactly what the captures searched.
            var scene = new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: new SceneReplayRequest([], 10,
                SceneContextRepresentation.Overview, Bounds: more.Prepend(a).SelectMany(c => c.Searches[0].Boxes).Aggregate((x, y) => x.Union(y))));
            var drawn = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, a, scene, AdditionalSnapshots: more),
                new Dictionary<string, byte[]>());
            Assert.That(drawn.Status, Is.EqualTo(SpaceReplayStatus.Answered), $"{drawn.Gap?.Kind} {drawn.Gap?.Reason}");
            Assert.That(drawn.Scene!.Artifact.Scene.Completeness.DeferredCandidates,
                Is.EqualTo(drawn.Scene.Omissions.Where(o => o.Reason == CoverageReason.Deferred).Sum(o => o.Count)));
            return drawn.Scene.Artifact.Scene.Completeness.DeferredCandidates ?? 0;
        }

        Assert.That(SpaceReplay.Compose([west, east]).Snapshot!.Coverage.Where(g => g.Reason == CoverageReason.Deferred),
            Is.EqualTo(new[] { new CoverageGap(HostPlacement, null, CoverageReason.Deferred, 14) }));
        Assert.That(Disclosed(west, east), Is.EqualTo(14));
        Assert.That(Disclosed(east, west), Is.EqualTo(14));
        Assert.That(Disclosed(west, OverviewDeferral("obs-east", new Aabb(10, 0, 0, 20, 20, 12), 8)), Is.EqualTo(15));
        Assert.That(Disclosed(west, west), Is.EqualTo(7), "One observation sent twice is one capture.");
    }

    /// <summary>
    ///     A deferral total no <see cref="CoverageGap.Count" /> can carry is invalid evidence, never an overflow: 2,147,483,647
    ///     and seven composed once ended the persistent runner with exit 1, and two placements of one snapshot overflowed the
    ///     picture's tally. Both are refused as typed invalid snapshots, through JSON as the runner reads them.
    /// </summary>
    [Test]
    public void DeferralTotalsPastInt32AreInvalidEvidenceNotAnOverflow() {
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var scene = new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
            Scene: new SceneReplayRequest([], 10, SceneContextRepresentation.Overview, Bounds: new Aabb(0, 0, 0, 10, 20, 12)));
        SpaceReplayResponse Run(SpaceObservationSnapshot a, SpaceObservationSnapshot? b = null) =>
            SpaceReplay.ExecuteJson(JsonConvert.SerializeObject(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, a, scene,
                AdditionalSnapshots: b is null ? null : [b]), settings), new Dictionary<string, byte[]>());
        var most = OverviewDeferral("obs-west", new Aabb(0, 0, 0, 10, 20, 12), int.MaxValue);
        var seven = OverviewDeferral("obs-east", new Aabb(10, 0, 0, 20, 20, 12), 7);

        Assert.That(Run(most).Status, Is.EqualTo(SpaceReplayStatus.Answered), "Int32.MaxValue alone is a count.");
        Assert.That(SpaceReplay.Compose([most, seven]).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot));
        Assert.That(Run(most, seven).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot));
        Assert.That(Run(seven, most).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot));

        var bothPlacements = most with {
            Searches = [most.Searches[0] with {
                Omissions = [.. most.Searches[0].Omissions, new Omission(LinkPlacement, null, CoverageReason.Deferred)] }],
            Coverage = [.. most.Coverage, new CoverageGap(LinkPlacement, null, CoverageReason.Deferred, 7)]
        };
        Assert.That(SpaceReplay.SnapshotDefect(bothPlacements), Does.Contain("coverage count can carry"));
        Assert.That(Run(bothPlacements).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot));
    }

    /// <summary>
    ///     A coverage count is a JSON integer in Int32 range, as TypeScript reads it: the string <c>"1"</c> was coerced to one,
    ///     and <c>1.5</c> or <c>2147483648</c> threw a reader exception that ended the runner with exit 4. Each is now a typed
    ///     invalid snapshot for its own request, in the primary or an additional snapshot.
    /// </summary>
    [Test]
    public void CoverageCountsAreStrictInt32OnTheWire() {
        var (snapshot, question) = DeferredDuctWorld();
        snapshot = snapshot with { Coverage = [new CoverageGap(HostPlacement, null, CoverageReason.Deferred, 1, new Aabb(4, 4, 4, 6, 6, 6))] };
        var request = JObject.FromObject(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, question),
            JsonSerializer.Create(SpaceReplayProtocol.CreateJsonSettings()));
        SpaceReplayResponse Run(string count, bool additional) {
            var json = (JObject)request.DeepClone();
            var target = (JObject)json["snapshot"]!;
            if (additional) {
                target = (JObject)target.DeepClone();
                target["observationId"] = "obs-deferred-again";
                json["additionalSnapshots"] = new JArray(target);
            }
            target["coverage"]![0]!["count"] = JToken.Parse(count);
            return SpaceReplay.ExecuteJson(json.ToString(), new Dictionary<string, byte[]>());
        }

        foreach (var additional in new[] { false, true }) {
            Assert.That(Run("1", additional).Gap?.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), $"1 additional={additional}");
            // Alone the largest count reads; beside the primary's one it is a total no count can carry.
            Assert.That(Run("2147483647", additional).Gap?.Kind,
                Is.EqualTo(additional ? SpaceReplayGapKind.InvalidSnapshot : SpaceReplayGapKind.Omitted), $"max additional={additional}");
            foreach (var bad in new[] { "\"1\"", "1.5", "1.0", "2147483648", "-2147483649", "1e3", "true", "null" }) {
                var replay = Run(bad, additional);
                Assert.That(replay.Status, Is.EqualTo(SpaceReplayStatus.Gap), $"{bad} additional={additional}");
                Assert.That(replay.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot), $"{bad} additional={additional}: {replay.Gap.Reason}");
            }
        }
    }

    /// <summary>An outline capture of <paramref name="searched" /> that drew one duct approximately before its slice stop
    ///     deferred <paramref name="count" /> host candidates of unknown extent, recorded as the producer records them: one
    ///     omission and one counted gap.</summary>
    private static SpaceObservationSnapshot OverviewDeferral(string id, Aabb searched, int count) {
        var uid = $"{id}-duct";
        var (cx, cy, cz) = ((searched.MinX + searched.MaxX) / 2, (searched.MinY + searched.MaxY) / 2, (searched.MinZ + searched.MaxZ) / 2);
        var box = new Aabb(cx - 1, cy - 0.5, cz - 0.5, cx + 1, cy + 0.5, cz + 0.5);
        var duct = new PlacedElementRef(id.Length * 1000 + (int)cx, uid, null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported,
            box, "Ducts", -2008000, HeightRole.None, null,
            new SceneOrientedBox([cx, cy, cz], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 0.5, 0.5], SceneBoxFrame.Bounds));
        return new(SpaceReplayProtocol.SchemaVersion, id, T0, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, Basis(),
            [new SpaceSearch([searched], SpaceDetail.Outline, ChaddsOverviewRules, [
                new Omission(HostPlacement, uid, CoverageReason.Approximate, box), new Omission(HostPlacement, null, CoverageReason.Deferred)])],
            [new CoverageGap(HostPlacement, uid, CoverageReason.Approximate, 1), new CoverageGap(HostPlacement, null, CoverageReason.Deferred, count)],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, [duct]),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, LinkPlacement, LinkKey, [])
            ], []);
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
