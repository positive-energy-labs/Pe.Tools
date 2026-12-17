using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Routing;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class SpaceReplayTests {
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-1", "open-1", 0);
    private static readonly DateTime FixedObservedAt = new(2026, 12, 16, 10, 30, 0, DateTimeKind.Utc);
    private static readonly double[] IdentityMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    // 90-degree rotation around Z (+X -> +Y, +Y -> -X, +Z -> +Z) translated to (24, 14, 0), det = +1.
    private static readonly double[] RotatedLinkMatrix = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 24, 14, 0, 1];
    // Mirror across X (-X, +Y, +Z) translated to (16, 0, 0), det = -1 (reflected placement!).
    private static readonly double[] ReflectedLinkMatrix = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 16, 0, 0, 1];

    private static readonly Aabb DefaultReach = new(0, 0, 0.5, 32, 20, 11.5);
    private static readonly RouteRequest DefaultRoute = new(
        [0, 0, 0.5, 32, 20, 11.5],
        new([2, 10, 6], [1, 0, 0], 1),
        new([30, 10, 6], [-1, 0, 0], 1),
        1, 1, 0.167, 0.25, 1);

    private static readonly double[][] StraightLine = [DefaultRoute.From.Point, DefaultRoute.To.Point];

    private static SourceObservation HostObs(long revision = 9, string worksets = "1,3") => new(
        HostPlacement,
        "host-doc",
        new(RevisionKind.Observed, revision, "v1", null, OpenFence, new("host-doc", "local", OpenFence, revision)),
        IdentityMatrix,
        SceneSourceState.Loaded,
        worksets);

    private static SourceObservation LinkObs(
        string linkUniqueId,
        double[] toHost,
        string docKey = "link-doc",
        long revision = 5,
        SceneSourceState state = SceneSourceState.Loaded,
        string worksets = ""
    ) => new(
        new("host-doc", linkUniqueId),
        docKey,
        state == SceneSourceState.Loaded
            ? new(RevisionKind.Observed, revision, "lv1", null, OpenFence, new(docKey, "link", OpenFence, revision))
            : new(RevisionKind.Unavailable, null, null, RevisionUnavailableReason.SourceUnread, null, null),
        toHost,
        state,
        worksets);

    private static double[] Corners(Aabb b) => [
        b.MinX, b.MinY, b.MinZ, b.MinX, b.MinY, b.MaxZ,
        b.MinX, b.MaxY, b.MinZ, b.MinX, b.MaxY, b.MaxZ,
        b.MaxX, b.MinY, b.MinZ, b.MaxX, b.MinY, b.MaxZ,
        b.MaxX, b.MaxY, b.MinZ, b.MaxX, b.MaxY, b.MaxZ
    ];

    private static EncodedGeometryChunk EncodeSolidBox(
        string docKey,
        long elementId,
        string uniqueId,
        Aabb localBox,
        string category = "Structural Framing",
        GeometryCoordinatePrecision precision = GeometryCoordinatePrecision.Float64
    ) {
        var tris = Box(new(localBox.MinX, localBox.MinY, localBox.MinZ), new(localBox.MaxX, localBox.MaxY, localBox.MaxZ), 0);
        var row = new PrimRow(0, elementId, uniqueId, category, PrimKind.Solid, localBox, tris.Length);
        var key = new ObservationKey(docKey, uniqueId, $"ver-{uniqueId}", RepresentationKind.NativeMesh);
        return SpaceGeometryChunkCodec.Encode(key, category, [row], tris, precision);
    }

    private static (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks) BuildSnapshot(
        Aabb? reach = null,
        IReadOnlyList<SourceObservation>? sources = null,
        IReadOnlyList<PlacedSourceSnapshot>? placedSources = null,
        IReadOnlyList<EncodedGeometryChunk>? encodedChunks = null,
        IReadOnlyList<Omission>? omissions = null,
        IReadOnlyList<CoverageGap>? coverage = null,
        Resolved? rulesOverride = null,
        long revision = 9
    ) {
        var box = reach ?? DefaultReach;
        var srcObs = sources ?? [HostObs(revision)];
        var kinds = (placedSources?.Select(s => s.Kind).Distinct().ToArray()
            ?? srcObs.Select(s => s.Placement.LinkUniqueId is null ? SourceKind.Host : SourceKind.RevitLink).Distinct().ToArray());
        var rules = rulesOverride ?? new Resolved(
            kinds,
            [],
            [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            box,
            [Corners(box)],
            SpaceRepresentations.NativeMesh,
            AcquisitionRequested: true);
        var region = new SearchedRegion("host-doc", OpenFence, revision, box, rules, omissions ?? [], srcObs);
        var pSources = placedSources ?? [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [])];
        var chunkList = encodedChunks ?? [];
        var snapshot = TestSnapshot.Of(
            SpaceReplayProtocol.SchemaVersion,
            "obs-20261216-001",
            FixedObservedAt,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            region,
            coverage ?? [],
            pSources,
            chunkList.Select(c => c.Ref).ToArray());
        var chunkBytes = chunkList.ToDictionary(c => c.Ref.Sha256, c => c.Bytes, StringComparer.OrdinalIgnoreCase);
        return (snapshot, chunkBytes);
    }

    [Test]
    public void UnifiedGeometryPlacementRepairsReflectedWindingAndPreservesOutwardNormals() {
        var localBox = new Aabb(0, 9, 5, 2, 11, 7);
        var localTris = Box(new(0, 9, 5), new(2, 11, 7), 0);
        var localRow = new PrimRow(0, 101, "beam-reflected", "Structural Framing", PrimKind.Solid, localBox, localTris.Length);

        Assert.That(Frame3.TryFromMatrix(ReflectedLinkMatrix, out var reflected), Is.True);
        Assert.That(reflected.IsRigid, Is.True);
        Assert.That(reflected.Reflected, Is.True);
        Assert.That(reflected.Determinant, Is.EqualTo(-1.0).Within(1e-12));

        // Red witness: transforming vertices with a negative-determinant matrix WITHOUT swapping (B, C)
        // turns every outward face normal inward (negative dot with (A - center)).
        var naivePlaced = localTris.Select(t => new Triangle3(reflected.Point(t.A), reflected.Point(t.B), reflected.Point(t.C), t.Prim)).ToArray();
        var center = new Vec3(15, 10, 6); // X in [14, 16], Y in [9, 11], Z in [5, 7]
        Assert.That(naivePlaced.All(t => (t.B - t.A).Cross(t.C - t.A).Dot(t.A - center) < 0), Is.True,
            "Naive placement without reflected-winding repair inverts every outward normal.");

        // Green proof: canonical Frame3.PlaceRows repairs winding on negative-determinant placements.
        var placedDouble = reflected.PlaceRows([localRow], localTris, sourceIndex: 1, PlacementPrecision.Double);
        Assert.That(placedDouble.Rows, Has.Length.EqualTo(1));
        Assert.That(placedDouble.Rows[0].Source, Is.EqualTo(1));
        Assert.That(placedDouble.Rows[0].Box, Is.EqualTo(new Aabb(14, 9, 5, 16, 11, 7)));
        Assert.That(placedDouble.Triangles.All(t => (t.B - t.A).Cross(t.C - t.A).Dot(t.A - center) > 0), Is.True);
        Assert.That(ClosedSolid.Classify(placedDouble.Triangles, center, PrimKind.Solid, true), Is.EqualTo(Containment.Inside));

        var placedPacked = reflected.PlaceRows([localRow], localTris, sourceIndex: 1, PlacementPrecision.PackedFloat32);
        Assert.That(placedPacked.Triangles.All(t => t.Packed), Is.True);
        Assert.That(placedPacked.Triangles.All(t => (t.B - t.A).Cross(t.C - t.A).Dot(t.A - center) > 0), Is.True);

        // Non-rigid (sheared/scaled) matrices must be rejected.
        double[] sheared = [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        Assert.That(Frame3.TryFromMatrix(sheared, out var nonRigid), Is.True);
        Assert.That(nonRigid.IsRigid, Is.False);
    }

    [Test]
    public void CoveredOfflineReplayMatchesInProcessRouterAcrossEmptyOccupiedAndRepeatedRotatedReflectedLinks() {
        // 1. Empty corridor certifies straight run and preserves observation provenance.
        var (emptySnap, emptyChunks) = BuildSnapshot();
        var emptyResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, emptySnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            emptyChunks);
        Assert.That(emptyResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(emptyResp.Route!.Certified, Has.Count.EqualTo(1));
        Assert.That(emptyResp.Route.Certified[0].Polyline, Is.EqualTo(StraightLine));
        Assert.That(emptyResp.Route.Evidence.ObservationId, Is.EqualTo("obs-20261216-001"));
        Assert.That(emptyResp.Route.Evidence.ObservedAt, Is.EqualTo(FixedObservedAt));

        // 2. Repeated rotated AND reflected link placements share ONE source-local chunk decoded once.
        // Local beam box [0..1, -5..5, 5.5..12]:
        //   - Under RotatedLinkMatrix (rot +90° Z, translate (20, 10, 0)): host X in [15, 25], Y in [10, 11], Z in [5.5, 12]
        //   - Under ReflectedLinkMatrix (mirror X, translate (16, 0, 0)): host X in [15, 16], Y in [-5, 5], Z in [5.5, 12]
        // Place beam in local [0..1, 0..20, 5.5..12] so reflected instance blocks Y in [0..20] at X in [15..16]!
        var sharedBeam = EncodeSolidBox("link-doc", 501, "beam-shared", new Aabb(0, 0, 5.5, 1, 20, 12));
        var linkA = LinkObs("inst-rotated", RotatedLinkMatrix);
        var linkB = LinkObs("inst-reflected", ReflectedLinkMatrix);
        var sources = new[] { HostObs(), linkA, linkB };
        var placedSources = new[] {
            new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", []),
            new PlacedSourceSnapshot(1, SourceKind.RevitLink, linkA.Placement, "link-doc", [
                new PlacedElementRef(501, "beam-shared", sharedBeam.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
            ]),
            new PlacedSourceSnapshot(2, SourceKind.RevitLink, linkB.Placement, "link-doc", [
                new PlacedElementRef(501, "beam-shared", sharedBeam.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
            ])
        };

        // Larger capture box [0..40, -5..25, 0..14] covering DefaultRoute's corridor [0..32, 0..20, 0.5..11.5].
        var (occupiedSnap, occupiedChunks) = BuildSnapshot(
            reach: new Aabb(0, -5, 0, 40, 25, 14),
            sources: sources,
            placedSources: placedSources,
            encodedChunks: [sharedBeam]);

        // Only ONE chunk in snapshot & map, shared by two distinct placements!
        Assert.That(occupiedSnap.Chunks, Has.Count.EqualTo(1));
        Assert.That(occupiedChunks, Has.Count.EqualTo(1));

        // Straight polyline at Y=10 is blocked by the reflected link placement at X in [15, 16], Y in [0, 20], Z in [5.5, 12].
        var straightResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, occupiedSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute with { CheckPolyline = StraightLine })),
            occupiedChunks);
        Assert.That(straightResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(straightResp.Route!.Certified, Is.Empty);
        Assert.That(straightResp.Route.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(straightResp.Route.Advisory.Single().Obstacle,
            Is.EqualTo(new SubjectExclusion("link-doc", linkB.Placement, "beam-shared")));

        // An offset polyline at Y=14.5, Z=6.5 penetrates the rotated link placement (X in [4, 24], Y in [14, 15], Z in [5.5, 12])!
        var rotatedHit = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, occupiedSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
                    Clearance: new SweepClearanceRequest([[6, 14.5, 6.5], [10, 14.5, 6.5]], 1.5, 1, 0.25))),
            occupiedChunks);
        Assert.That(rotatedHit.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(rotatedHit.Clearance!.Segments.Single().Verdict, Is.EqualTo("HIT"));
        Assert.That(rotatedHit.Clearance.Segments.Single().Nearest!.LinkInstanceUniqueId, Is.EqualTo("inst-rotated"));

        // Full route search ducks under the reflected beam and certifies a detour!
        var detourResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, occupiedSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            occupiedChunks);
        Assert.That(detourResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(detourResp.Route!.Certified, Has.Count.EqualTo(1));
        var detour = detourResp.Route.Certified[0];
        Assert.That(detour.Verdict, Is.EqualTo(RouteVerdict.Clear));
        Assert.That(detour.LengthFt, Is.GreaterThan(28.0));

        // Exact parity check against direct in-process CorridorRouter.Solve over the same placed sources.
        Assert.That(Frame3.TryFromMatrix(RotatedLinkMatrix, out var fA), Is.True);
        Assert.That(Frame3.TryFromMatrix(ReflectedLinkMatrix, out var fB), Is.True);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(sharedBeam.Bytes, sharedBeam.Ref, out var decoded, out _), Is.True);
        var pA = fA.PlaceRows(decoded!.Rows, decoded.Triangles, 1);
        var pB = fB.PlaceRows(decoded.Rows, decoded.Triangles, 2);
        var directRouter = new CorridorRouter(DefaultRoute);
        var directAnswer = directRouter.Solve(
            detourResp.Route.Evidence,
            [
                new RouteSource<Triangle3>(0, SourceKind.Host, HostPlacement, "host-doc", [], []),
                new RouteSource<Triangle3>(1, SourceKind.RevitLink, linkA.Placement, "link-doc", pA.Rows, pA.Triangles),
                new RouteSource<Triangle3>(2, SourceKind.RevitLink, linkB.Placement, "link-doc", pB.Rows, pB.Triangles)
            ],
            () => sources);
        Assert.That(directAnswer.Certified.Single().Polyline, Is.EqualTo(detour.Polyline));
        Assert.That(directAnswer.Certified.Single().LengthFt, Is.EqualTo(detour.LengthFt));

        // Verify full JSON round-trip with canonical camelCase + EnumMember settings.
        var jsonSettings = SpaceReplayProtocol.CreateJsonSettings();
        var serialized = JsonConvert.SerializeObject(detourResp, jsonSettings);
        var roundTripped = JsonConvert.DeserializeObject<SpaceReplayResponse>(serialized, jsonSettings);
        Assert.That(roundTripped!.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(roundTripped.Route!.Certified.Single().Polyline, Is.EqualTo(detour.Polyline));
    }

    [Test]
    public void CrossingBoundaryOrCroppedSceneReturnsOutsideReachGapNeverClear() {
        var (snap, chunks) = BuildSnapshot(reach: DefaultReach);

        // Route extending 0.5 ft beyond MaxX=32 -> OutsideReach.
        var outsideRoute = DefaultRoute with { Corridor = [0, 0, 0.5, 32.5, 20, 11.5] };
        var routeGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: outsideRoute)),
            chunks);
        Assert.That(routeGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(routeGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(routeGap.Gap.RegionGap, Is.EqualTo(RegionGap.OutsideReach));
        Assert.That(routeGap.Route, Is.Null);

        // Sweep whose centerline is inside DefaultReach (Y=19.5), but width(1.0)/2 + clearance(0.5) crosses Y=20 -> OutsideReach!
        var sweepOverflow = new SweepClearanceRequest([[2, 19.5, 6], [10, 19.5, 6]], 1.0, 1.0, 0.5);
        var sweepGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: sweepOverflow)),
            chunks);
        Assert.That(sweepGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(sweepGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        // Disjoint multi-box scene (two focus boxes, not one complete covering box) cannot certify the gap between them!
        var croppedRules = snap.SearchedRegions[0].Rules with {
            Reach = [Corners(new Aabb(0, 0, 0.5, 10, 20, 11.5)), Corners(new Aabb(22, 0, 0.5, 32, 20, 11.5))]
        };
        var (croppedSnap, _) = BuildSnapshot(reach: DefaultReach, rulesOverride: croppedRules);
        var croppedGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, croppedSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            chunks);
        Assert.That(croppedGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(croppedGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
    }

    [Test]
    public void InsideClosedSolidOrOpenShellNeverCertifiesClear() {
        // Giant closed solid [0..30, 0..20, 1..11] completely encloses sweep [10,10,6] -> [14,10,6] with NO surface intersection!
        var giantSolid = EncodeSolidBox("host-doc", 701, "solid-enclosing", new Aabb(0, 0, 1, 30, 20, 11));
        var (snap, chunks) = BuildSnapshot(
            reach: new Aabb(-2, -2, 0, 32, 22, 12),
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(701, "solid-enclosing", giantSolid.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
            ])],
            encodedChunks: [giantSolid]);

        var sweepReq = new SweepClearanceRequest([[10, 10, 6], [14, 10, 6]], 1, 1, 0.5);
        var sweepResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: sweepReq)),
            chunks);
        Assert.That(sweepResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sweepResp.Clearance!.Segments.Single().Verdict, Is.EqualTo("HIT"));
        Assert.That(sweepResp.Clearance.Segments.Single().SurfaceObservation, Is.EqualTo("enclosed-in-solid"));
        Assert.That(sweepResp.Clearance.Segments.Single().Nearest!.UniqueId, Is.EqualTo("solid-enclosing"));
        Assert.That(sweepResp.Clearance.Segments.Single().MinGapFt, Is.EqualTo(-5.0).Within(1e-6));
        Assert.That(sweepResp.Clearance.MinClearanceFt, Is.EqualTo(-5.0).Within(1e-6));
        Assert.That(sweepResp.Clearance.Obstructions!.Single().DistanceFt, Is.EqualTo(-5.0).Within(1e-6));

        // Point containment inside vs outside closed solid.
        var insideResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([12, 10, 6]))),
            chunks);
        Assert.That(insideResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(insideResp.Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Inside));
        Assert.That(insideResp.Containment.ContainingSubject, Is.EqualTo(new SubjectExclusion("host-doc", HostPlacement, "solid-enclosing")));

        var outsideResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([31, 10, 6]))),
            chunks);
        Assert.That(outsideResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(outsideResp.Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Outside));

        // Open shell (one triangle removed) enclosing point MUST yield UNKNOWN, never CLEAR/OUTSIDE!
        var fullTris = Box(new(0, 0, 1), new(30, 20, 11), 0);
        var openTris = fullTris[..^1];
        var openRow = new PrimRow(0, 702, "open-shell", "Generic Models", PrimKind.Solid, new Aabb(0, 0, 1, 30, 20, 11), openTris.Length);
        var openChunk = SpaceGeometryChunkCodec.Encode(
            new ObservationKey("host-doc", "open-shell", "v1", RepresentationKind.NativeMesh),
            "Generic Models", [openRow], openTris);
        var (openSnap, openChunks) = BuildSnapshot(
            reach: new Aabb(-2, -2, 0, 32, 22, 12),
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(702, "open-shell", openChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
            ])],
            encodedChunks: [openChunk]);

        var openContainment = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, openSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([12, 10, 6]))),
            openChunks);
        Assert.That(openContainment.Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Unknown));

        var openSweep = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, openSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: sweepReq)),
            openChunks);
        Assert.That(openSweep.Clearance!.Segments.Single().Verdict, Is.EqualTo("UNKNOWN"));
    }

    [Test]
    public void OmissionsUnloadedLinksIncompatibleRevisionsAndOverviewBoxesRefuseCertification() {
        // 1. Unlocated omission -> Omitted gap.
        var (unlocatedSnap, chunks) = BuildSnapshot(omissions: [new Omission(HostPlacement, "missing-wall", CoverageReason.FailedGeometry, null)]);
        var unlocatedGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, unlocatedSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            chunks);
        Assert.That(unlocatedGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(unlocatedGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

        // 2. PartialGeometry omission even outside asked sub-box -> Omitted gap (per SearchedRegion.CoverageGap).
        var (partialSnap, _) = BuildSnapshot(
            reach: new Aabb(0, 0, 0, 50, 30, 15),
            omissions: [new Omission(HostPlacement, "partial-elem", CoverageReason.PartialGeometry, new Aabb(45, 25, 0, 48, 28, 3))]);
        var partialGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, partialSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            chunks);
        Assert.That(partialGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(partialGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

        // 3. Unloaded link -> UnloadedSource gap.
        var unloadedLink = LinkObs("link-unloaded", IdentityMatrix, state: SceneSourceState.Unloaded);
        var (unloadedSnap, _) = BuildSnapshot(
            sources: [HostObs(), unloadedLink],
            placedSources: [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", []),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, unloadedLink.Placement, "link-doc", [])
            ]);
        var unloadedGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, unloadedSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            chunks);
        Assert.That(unloadedGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(unloadedGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnloadedSource));
        Assert.That(unloadedGap.Gap.Placement, Is.EqualTo(unloadedLink.Placement));

        // 4. Incompatible revision / opening / document / worksets -> explicit gaps.
        var (goodSnap, _) = BuildSnapshot();
        var revGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, goodSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute), ExpectedRevision: 10),
            chunks);
        Assert.That(revGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(revGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.IncompatibleRevision));

        var openGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, goodSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute),
                ExpectedFence: new DocumentOpenFence("inc-1", "open-2", 0)),
            chunks);
        Assert.That(openGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OtherOpening));

        var docGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, goodSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute), ExpectedDocumentKey: "other-doc"),
            chunks);
        Assert.That(docGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OtherDocument));

        var wsGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, goodSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute),
                ExpectedSources: [HostObs(worksets: "1,2,3")]),
            chunks);
        Assert.That(wsGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.IncompatibleRevision));

        // 5. Overview/proxy representation cannot certify clearance -> BroaderRules gap.
        var (overviewSnap, _) = BuildSnapshot(rulesOverride: goodSnap.SearchedRegions[0].Rules with { Representation = SpaceRepresentations.For(SceneContextRepresentation.Overview) });
        var overviewGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, overviewSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            chunks);
        Assert.That(overviewGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(overviewGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));
    }

    [Test]
    public void MissingOrCorruptedGeometryChunksFailClosedWithNamedGap() {
        var solid = EncodeSolidBox("host-doc", 901, "wall-1", new Aabb(15, 5, 5, 16, 15, 11));
        var (snap, chunks) = BuildSnapshot(
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(901, "wall-1", solid.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
            ])],
            encodedChunks: [solid]);
        var req = new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0, 0, 0.5, 32, 20, 11.5])));

        // Baseline valid corridor query succeeds and names wall-1.
        var ok = SpaceReplay.Execute(req, chunks);
        Assert.That(ok.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(ok.Corridor!.Obstacles.Single().Handle.UniqueId, Is.EqualTo("wall-1"));

        // 1. Missing chunk -> MissingChunk gap.
        var missing = SpaceReplay.Execute(req, new Dictionary<string, byte[]>());
        Assert.That(missing.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(missing.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.MissingChunk));
        Assert.That(missing.Gap.ChunkSha256, Is.EqualTo(solid.Ref.Sha256));

        // 2. Same-length 1-bit flip -> CorruptChunk gap.
        var flipped = solid.Bytes.ToArray();
        flipped[^1] ^= 0x01;
        var corruptBit = SpaceReplay.Execute(req, new Dictionary<string, byte[]> { [solid.Ref.Sha256] = flipped });
        Assert.That(corruptBit.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(corruptBit.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.CorruptChunk));

        // 3. Truncated chunk -> CorruptChunk gap.
        var truncated = solid.Bytes[..^4];
        var corruptLen = SpaceReplay.Execute(req, new Dictionary<string, byte[]> { [solid.Ref.Sha256] = truncated });
        Assert.That(corruptLen.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(corruptLen.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.CorruptChunk));

        // 4. Trailing byte even if SHA-256 and ByteLength match -> binary decoder rejects trailing garbage!
        var withTrailing = solid.Bytes.Concat([(byte)0xFF]).ToArray();
        var trailingSha = SpaceGeometryChunkCodec.ComputeSha256Hex(withTrailing);
        var tamperedSnap = snap with {
            Chunks = [solid.Ref with { Sha256 = trailingSha, ByteLength = withTrailing.LongLength }],
            Sources = [snap.Sources[0] with { Elements = [snap.Sources[0].Elements[0] with { ChunkSha256 = trailingSha }] }]
        };
        var trailingGap = SpaceReplay.Execute(req with { Snapshot = tamperedSnap }, new Dictionary<string, byte[]> { [trailingSha] = withTrailing });
        Assert.That(trailingGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(trailingGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.CorruptChunk));
    }

    [Test]
    public void Float32PackedChunksAndCurve2DRibbonsRoundTripAndReplayCleanly() {
        var box = new Aabb(14, 9, 5, 16, 11, 7);
        var packedChunk = EncodeSolidBox("host-doc", 910, "packed-solid", box, precision: GeometryCoordinatePrecision.Float32);
        Assert.That(packedChunk.Ref.Precision, Is.EqualTo(GeometryCoordinatePrecision.Float32));
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(packedChunk.Bytes, packedChunk.Ref, out var decodedPacked, out _), Is.True);
        Assert.That(decodedPacked!.Triangles.All(t => t.Packed), Is.True);

        // Curve2D ribbon with layer + extrusion preserves HasCurves and Extrusion metadata across binary codec.
        var ribbonTris = new Triangle3[] {
            new(new(5, 5, 0), new(8, 5, 0), new(8, 5, 10), 0),
            new(new(5, 5, 0), new(8, 5, 10), new(5, 5, 10), 0)
        };
        var ribbonRow = new PrimRow(0, 911, "cad-layer-1", "Import Symbols", PrimKind.Curve2D, new Aabb(5, 5, 0, 8, 5, 10),
            ribbonTris.Length, Layer: "A-WALL", Extrusion: new Extrusion(10.0, ["level-above"]), HeightRole: HeightRole.None);
        var ribbonChunk = SpaceGeometryChunkCodec.Encode(
            new ObservationKey("host-doc", "cad-layer-1", "v1", RepresentationKind.NativeCurves),
            "Import Symbols", [ribbonRow], ribbonTris, GeometryCoordinatePrecision.Float64);
        Assert.That(ribbonChunk.Ref.HasCurves, Is.True);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(ribbonChunk.Bytes, ribbonChunk.Ref, out var decodedRibbon, out _), Is.True);
        Assert.That(decodedRibbon!.HasCurves, Is.True);
        Assert.That(decodedRibbon.Rows[0].Layer, Is.EqualTo("A-WALL"));
        Assert.That(decodedRibbon.Rows[0].Extrusion!.MaxHeightFt, Is.EqualTo(10.0));
        Assert.That(decodedRibbon.Rows[0].Extrusion!.Reasons, Is.EqualTo(new[] { "level-above" }));

        var (snap, chunks) = BuildSnapshot(
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(910, "packed-solid", packedChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None),
                new PlacedElementRef(911, "cad-layer-1", ribbonChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
            ])],
            encodedChunks: [packedChunk, ribbonChunk]);

        // Route replay ignores Curve2D ribbons and blocks on the packed solid.
        var routeResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute with { CheckPolyline = StraightLine })),
            chunks);
        Assert.That(routeResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(routeResp.Route!.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(routeResp.Route.Advisory.Single().Obstacle!.SubjectUniqueId, Is.EqualTo("packed-solid"));
    }
}
