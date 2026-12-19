using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     What one capture's searched boxes carry. A Scene capture searches one box per focus member (Walden EX 37: 216,
///     Chadds SA 7: 501). Every box used to repeat the capture's whole omission list, so the snapshot grew members ×
///     omissions: 150 × 700 bounded deferrals wrote 34 MiB and 501 × 2,000 unbounded overview deferrals 246 MiB, past the
///     runner's 32 MiB frame (Cleremont SA 19 "Invalid string length", Walden "Request JSON length 278116120") and Revit's
///     heap (Chadds "Insufficient memory"). Each box now carries only the omissions that bear on it, and a placement's
///     unbounded deferrals are one omission. These proofs hold both to the same coverage verdicts.
/// </summary>
[TestFixture]
public sealed class SpaceOmissionScopeTests {
    private const string Host = "host-doc";
    private const string LinkKey = "link-doc";
    private static readonly Placement HostPlacement = new(Host, null);
    private static readonly Placement LinkPlacement = new(Host, "link-inst");
    private static readonly DocumentOpenFence Fence = new("inc-scope", "open-scope", 0);
    private static readonly DateTime T0 = new(2026, 12, 18, 9, 0, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly SpaceCaptureRules OverviewRules =
        new([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: false);
    private static readonly SpaceCaptureRules MeshRules =
        new([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: true);

    private static EvidenceBasis Basis() => new(Host, Fence, 1, [
        new SourceObservation(HostPlacement, Host,
            new SourceRevision(RevisionKind.Observed, 1, "v1", null, Fence, new DocumentBasisRef(Host, Host, Fence, 1)),
            Identity, SceneSourceState.Loaded, "")
    ]);

    private static string Uid(int i) => $"0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0-{i:x8}";

    [Test]
    public void EachBoxKeepsGlobalUnboundedAndOverlappingOmissionsOnly() {
        var a = new Aabb(0, 0, 0, 20, 20, 12);
        var b = new Aabb(30, 0, 0, 50, 20, 12);
        var inA = new Omission(HostPlacement, Uid(1), CoverageReason.Deferred, new Aabb(5, 5, 1, 6, 6, 2));
        var inB = new Omission(HostPlacement, Uid(2), CoverageReason.Approximate, new Aabb(35, 5, 1, 36, 6, 2));
        var touchesA = new Omission(HostPlacement, Uid(3), CoverageReason.Deferred, new Aabb(20, 5, 1, 21, 6, 2));
        var unbounded = new Omission(HostPlacement, Uid(4), CoverageReason.Deferred);
        var partial = new Omission(HostPlacement, Uid(5), CoverageReason.PartialGeometry, new Aabb(100, 100, 100, 101, 101, 101));
        var unread = new Omission(LinkPlacement, null, CoverageReason.SourceUnread);
        Omission[] all = [inA, inB, touchesA, unbounded, partial, unread];

        var boxes = SpaceCoverage.SearchedBoxes([a, b], SpaceDetail.Outline, OverviewRules, all);

        Assert.That(boxes[0].Omissions, Is.EquivalentTo(new[] { inA, touchesA, unbounded, partial, unread }),
            "A box keeps what lies in it, what touches its face, what has no known extent, and every global omission.");
        Assert.That(boxes[1].Omissions, Is.EquivalentTo(new[] { inB, unbounded, partial, unread }),
            "A bounded omission wholly outside a box is not repeated on it.");
    }

    /// <summary>
    ///     Soundness: a covered point of an omitted element lies in its box, so every searched box that covers it overlaps
    ///     that box and keeps the omission. Over many asks the scoped boxes give exactly the verdicts and disclosed
    ///     omissions the unscoped ones gave: strict verbs (clearance, Pea, pins) never read full-clear through an omission.
    ///     Gap kinds match too, except where the only omissions in the ask lie outside every searched box.
    /// </summary>
    [Test]
    public void ScopedBoxesGiveEveryVerdictTheUnscopedBoxesGave() {
        var random = new Random(20261218);
        double Next(double max) => Math.Round(random.NextDouble() * max, 1);
        Aabb RandomBox(double maxSize) {
            var (x, y, z) = (Next(60), Next(30), Next(10));
            return new Aabb(x, y, z, x + 0.5 + Next(maxSize), y + 0.5 + Next(maxSize), z + 0.5 + Next(maxSize / 2));
        }

        var basis = Basis();
        for (var trial = 0; trial < 200; trial++) {
            var members = Enumerable.Range(0, 2 + random.Next(10)).Select(_ => RandomBox(25)).ToArray();
            var omissions = Enumerable.Range(0, random.Next(12)).Select(i => new Omission(HostPlacement, Uid(i),
                    (i % 3) switch { 0 => CoverageReason.Deferred, 1 => CoverageReason.Approximate, _ => CoverageReason.FailedGeometry },
                    i % 7 == 6 ? null : RandomBox(4)))
                .ToArray();
            foreach (var (detail, rules) in new[] { (SpaceDetail.Outline, OverviewRules), (SpaceDetail.Mesh, MeshRules) }) {
                var scoped = SpaceCoverage.SearchedBoxes(members, detail, rules, omissions);
                var unscoped = members.Select(m => new SearchedBox(m, detail, rules, omissions)).ToArray();
                for (var ask = 0; ask < 25; ask++) {
                    var box = RandomBox(15);
                    foreach (var disclosed in new[] { false, true }) {
                        var question = new CoverageAsk(basis, box, detail, rules, AllowDisclosedOmissions: disclosed);
                        var want = SpaceCoverage.Cover(basis, unscoped, question);
                        var got = SpaceCoverage.Cover(basis, scoped, question);
                        var context = $"trial {trial} ask {box} detail {detail} disclosed {disclosed}";
                        Assert.That(got.IsCovered, Is.EqualTo(want.IsCovered), context);
                        // One refinement: an omission inside the ask but outside every searched box no longer
                        // withholds the boxes, so the gap names the unsearched reach to acquire instead.
                        var inAsk = omissions.Where(o => o.Box is { } ob && ob.Overlaps(box)
                            && !(o.Reason == CoverageReason.Approximate && detail == SpaceDetail.Outline)).ToArray();
                        var refined = want.Gap?.Kind == SpaceReplayGapKind.Omitted && got.Gap?.Kind == SpaceReplayGapKind.OutsideReach
                            && inAsk.Length > 0 && !inAsk.Any(o => members.Any(m => m.Overlaps(o.Box!.Value)));
                        if (!refined) Assert.That(got.Gap?.Kind, Is.EqualTo(want.Gap?.Kind), context);
                        if (want.Covered is { } covered)
                            Assert.That(got.Covered!.DisclosedOmissions, Is.EquivalentTo(covered.DisclosedOmissions), context);
                    }
                }
            }
        }
    }

    [Test]
    public void AnOmittedElementInsideTheAskStillWithholdsTheBoxesThatCoverIt() {
        var basis = Basis();
        var a = new Aabb(0, 0, 0, 20, 20, 12);
        var b = new Aabb(20, 0, 0, 40, 20, 12);
        var straddles = new Omission(HostPlacement, Uid(1), CoverageReason.Deferred, new Aabb(18, 5, 1, 22, 6, 2));
        var farInB = new Omission(HostPlacement, Uid(2), CoverageReason.Deferred, new Aabb(35, 5, 1, 36, 6, 2));
        var boxes = SpaceCoverage.SearchedBoxes([a, b], SpaceDetail.Mesh, MeshRules, [straddles, farInB]);
        Assert.That(boxes.All(sb => sb.Omissions.Contains(straddles)), Is.True);

        CoverageResult Strict(Aabb ask) => SpaceCoverage.Cover(basis, boxes, new CoverageAsk(basis, ask, SpaceDetail.Mesh, MeshRules));
        Assert.That(Strict(new Aabb(1, 1, 1, 10, 10, 10)).IsCovered, Is.True, "Nothing omitted lies in this ask.");
        Assert.That(Strict(new Aabb(15, 1, 1, 25, 10, 10)).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));
        Assert.That(Strict(new Aabb(0, 0, 0, 40, 20, 12)).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));
        Assert.That(Strict(new Aabb(34, 4, 0, 37, 7, 3)).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));
    }

    [Test]
    public void HundredFiftyMembersBySevenHundredBoundedOmissionsStayFarUnderTheFrame() {
        var omissions = Enumerable.Range(0, 700)
            .Select(i => new Omission(HostPlacement, Uid(i), CoverageReason.Deferred, new Aabb(i, i % 20, 0, i + 1, i % 20 + 1, 10)))
            .ToArray();
        var members = Enumerable.Range(0, 150).Select(m => new Aabb(m * 3, 0, 0, m * 3 + 20, 20, 12)).ToArray();
        var snapshot = Snapshot([new SpaceSearch(members, SpaceDetail.Mesh, MeshRules, omissions)], omissions);

        var bytes = JsonBytes(snapshot);
        TestContext.WriteLine($"150 members x 700 bounded omissions: {bytes} bytes ({bytes / 1048576.0:F2} MiB)");
        Assert.That(bytes, Is.LessThan(2L * 1024 * 1024), "Today's shape wrote 34.2 MiB.");
        // Overview then detailed of one basis travel in one replay request.
        var request = new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([], 10, SceneContextRepresentation.Meshes)),
            AdditionalSnapshots: [snapshot with { ObservationId = "obs-detailed" }]);
        Assert.That(JsonBytes(request), Is.LessThan(SpaceReplayProtocol.MaxJsonBytes / 8));
        foreach (var o in omissions)
            Assert.That(snapshot.SearchedBoxes().Where(sb => sb.Box.Overlaps(o.Box!.Value)).All(sb => sb.Omissions.Contains(o)), Is.True);
    }

    [Test]
    public void DeferralsCollapseToOnePerPlacement() {
        var hostDeferred = Enumerable.Range(0, 2000).Select(i => new Omission(HostPlacement, Uid(i), CoverageReason.Deferred)).ToArray();
        var linkDeferred = Enumerable.Range(0, 300)
            .Select(i => new Omission(LinkPlacement, Uid(i), CoverageReason.Deferred, new Aabb(i, 0, 1, i + 1, 2, 3))).ToArray();
        var bounded = new Omission(HostPlacement, Uid(9001), CoverageReason.Deferred, new Aabb(1, 1, 1, 2, 2, 2));
        var partial = new Omission(HostPlacement, Uid(9002), CoverageReason.PartialGeometry);
        var noBounds = new Omission(HostPlacement, Uid(9003), CoverageReason.FailedGeometry);

        var collapsed = SpaceCoverage.CollapseDeferrals([.. hostDeferred, .. linkDeferred, bounded, partial, noBounds]);

        Assert.That(collapsed, Is.EquivalentTo(new[] {
            new Omission(HostPlacement, null, CoverageReason.Deferred),
            new Omission(LinkPlacement, null, CoverageReason.Deferred, new Aabb(0, 0, 1, 300, 2, 3)),
            partial, noBounds
        }), "One deferral per source model: unbounded when any extent is unknown, else the union; every other reason stays.");

        var members = Enumerable.Range(0, 501).Select(m => new Aabb(m * 3, 0, 0, m * 3 + 20, 20, 12)).ToArray();
        var snapshot = Snapshot([new SpaceSearch(members, SpaceDetail.Outline, OverviewRules, collapsed)], []);
        var bytes = JsonBytes(snapshot);
        TestContext.WriteLine($"501 members x 2,301 deferrals: {bytes} bytes ({bytes / 1048576.0:F2} MiB)");
        Assert.That(bytes, Is.LessThan(2L * 1024 * 1024), "Today's shape wrote about 280 MiB.");
    }

    /// <summary>
    ///     A collapsed overview slice still reads as incomplete: its picture is drawn, discloses a deferral and is not
    ///     complete (what the host's warm continuation keys on), a strict ask over it is a gap, and a later complete
    ///     slice of the same basis supersedes it.
    /// </summary>
    [Test]
    public void CollapsedOverviewSliceStillContinuesAndDisclosesItsGap() {
        var basis = Basis();
        var reach = new Aabb(0, 0, 0, 40, 20, 12);
        Aabb[] members = [new(0, 0, 0, 14, 20, 12), new(13, 0, 0, 27, 20, 12), new(26, 0, 0, 40, 20, 12)];
        const int total = 120, cutoff = 64;
        var partialElements = new List<PlacedElementRef>();
        var completeElements = new List<PlacedElementRef>();
        var perElement = new List<Omission>();
        var perElementCoverage = new List<CoverageGap>();
        for (var i = 0; i < total; i++) {
            var uid = Uid(i);
            var box = new Aabb(1 + i % 30, 1 + i / 30 * 3, 2, 1.5 + i % 30, 1.5 + i / 30 * 3, 3);
            var approx = new PlacedElementRef(1000 + i, uid, null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported, box, "Ducts");
            completeElements.Add(approx);
            if (i < cutoff) {
                partialElements.Add(approx);
                perElementCoverage.Add(new CoverageGap(HostPlacement, uid, CoverageReason.Approximate, 1));
            } else {
                // Scene.cs slice stop: deferred without reading bounds, so no element row, one counted unbounded gap.
                perElement.Add(new Omission(HostPlacement, uid, CoverageReason.Deferred));
                perElementCoverage.Add(new CoverageGap(HostPlacement, uid, CoverageReason.Deferred, 1));
            }
        }
        var omissions = SpaceCoverage.CollapseDeferrals(perElement);
        var partialCoverage = SpaceCoverage.CollapseDeferrals(perElementCoverage);
        Assert.That(partialCoverage.Where(g => g.Reason == CoverageReason.Deferred),
            Is.EqualTo(new[] { new CoverageGap(HostPlacement, null, CoverageReason.Deferred, total - cutoff) }));
        var partialSearch = new SpaceSearch(members, SpaceDetail.Outline, OverviewRules, omissions);
        var partialBoxes = partialSearch.SearchedBoxes();
        Assert.That(partialBoxes.All(sb => sb.Omissions.Count == 1), Is.True, "One deferral per placement on each box, not 56.");

        var partial = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "obs-partial", T0, SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt, basis, [partialSearch], partialCoverage,
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, partialElements)], []);
        var scene = new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
            Scene: new SceneReplayRequest([], 0, SceneContextRepresentation.Overview, Bounds: reach));

        var drawn = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, partial, scene), new Dictionary<string, byte[]>());
        Assert.That(drawn.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(drawn.Scene!.Artifact.Scene.Completeness.Complete, Is.False);
        Assert.That(drawn.Scene.Artifact.Scene.Completeness.DeferredCandidates, Is.EqualTo(total - cutoff));
        Assert.That(drawn.Scene.Omissions.Where(o => o.Reason == CoverageReason.Deferred).Sum(o => o.Count), Is.EqualTo(total - cutoff),
            "The host continues a slice whose incomplete picture discloses a deferral, counted.");

        var strict = SpaceCoverage.Cover(basis, partialBoxes, new CoverageAsk(basis, new Aabb(2, 2, 2, 3, 3, 3), SpaceDetail.Outline, OverviewRules));
        Assert.That(strict.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), "An unbounded deferral withholds every box it is on.");

        var complete = partial with {
            ObservationId = "obs-complete",
            ObservedAt = T0.AddSeconds(2),
            Searches = [new SpaceSearch(members, SpaceDetail.Outline, OverviewRules, [])],
            Coverage = completeElements.Select(e => new CoverageGap(HostPlacement, e.SubjectUniqueId, CoverageReason.Approximate, 1)).ToArray(),
            Sources = [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host, completeElements)]
        };
        var composed = SpaceReplay.Compose([partial, complete]);
        Assert.That(composed.Gap, Is.Null);
        var resumed = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed.Snapshot!, scene), new Dictionary<string, byte[]>());
        Assert.That(resumed.Scene!.Artifact.Scene.Completeness.Complete, Is.True);
        Assert.That(resumed.Scene.Omissions.Any(o => o.Reason == CoverageReason.Deferred), Is.False);
    }

    [Test]
    public void StreamedSnapshotIsTheCanonicalJsonAndRoundTrips() {
        var omissions = Enumerable.Range(0, 40)
            .Select(i => new Omission(HostPlacement, Uid(i), CoverageReason.Deferred, i % 5 == 0 ? null : new Aabb(i, 0, 0, i + 1, 1, 1)))
            .ToArray();
        var members = Enumerable.Range(0, 12).Select(m => new Aabb(m * 3, 0, 0, m * 3 + 20, 20, 12)).ToArray();
        var snapshot = Snapshot([new SpaceSearch(members, SpaceDetail.Mesh, MeshRules,
            SpaceCoverage.CollapseDeferrals(omissions))], omissions);
        var settings = SpaceReplayProtocol.CreateJsonSettings();

        using var streamed = new MemoryStream();
        SpaceReplayProtocol.WriteJson(streamed, snapshot);
        var bytes = streamed.ToArray();

        var whole = JsonConvert.SerializeObject(snapshot, settings);
        Assert.That(bytes, Is.EqualTo(new UTF8Encoding(false).GetBytes(whole)), "Streaming writes the same bytes, without a BOM.");
        var read = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(Encoding.UTF8.GetString(bytes), settings)!;
        Assert.That(JsonConvert.SerializeObject(read, settings), Is.EqualTo(whole));
        Assert.That(read.SearchedBoxes().Select(sb => sb.Omissions), Is.EqualTo(snapshot.SearchedBoxes().Select(sb => sb.Omissions)));
    }

    private static SpaceObservationSnapshot Snapshot(IReadOnlyList<SpaceSearch> searches, IReadOnlyList<Omission> omitted) =>
        new(SpaceReplayProtocol.SchemaVersion, "obs-scope", T0, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            Basis(), searches, omitted.Select(o => new CoverageGap(o.Placement, o.SubjectUniqueId, o.Reason, 1)).ToArray(),
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, Host,
                omitted.Select((o, i) => new PlacedElementRef(1000 + i, o.SubjectUniqueId!, null, AcquisitionOutcome.Deferred,
                    AcquisitionReason.Budget, o.Box, "Ducts")).ToArray())],
            []);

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
