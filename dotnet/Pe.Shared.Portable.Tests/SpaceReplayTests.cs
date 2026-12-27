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

    private static readonly double[] RotatedLinkMatrix = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 24, 14, 0, 1];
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
        SpaceCaptureRules? rulesOverride = null,
        SpaceDetail detail = SpaceDetail.Mesh,
        long revision = 9
    ) {
        var box = reach ?? DefaultReach;
        var srcObs = sources ?? [HostObs(revision)];
        var kinds = (placedSources?.Select(s => s.Kind).Distinct().ToArray()
            ?? srcObs.Select(s => s.Placement.LinkUniqueId is null ? SourceKind.Host : SourceKind.RevitLink).Distinct().ToArray());
        var rules = rulesOverride ?? new SpaceCaptureRules(
            kinds,
            [],
            [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            AcquisitionRequested: detail != SpaceDetail.Outline);
        var basis = new EvidenceBasis("host-doc", OpenFence, revision, srcObs);
        var searched = new SpaceSearch([box], detail, rules, omissions ?? []);
        var pSources = placedSources ?? [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [])];
        var chunkList = encodedChunks ?? [];
        var snapshot = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            "obs-20261216-001",
            FixedObservedAt,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            basis,
            [searched],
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

        var naivePlaced = localTris.Select(t => new Triangle3(reflected.Point(t.A), reflected.Point(t.B), reflected.Point(t.C), t.Prim)).ToArray();
        var center = new Vec3(15, 10, 6);
        Assert.That(naivePlaced.All(t => (t.B - t.A).Cross(t.C - t.A).Dot(t.A - center) < 0), Is.True,
            "Naive placement without reflected-winding repair inverts every outward normal.");

        var placedDouble = reflected.PlaceRows([localRow], localTris, sourceIndex: 1, PlacementPrecision.Double);
        Assert.That(placedDouble.Rows, Has.Length.EqualTo(1));
        Assert.That(placedDouble.Rows[0].Source, Is.EqualTo(1));
        Assert.That(placedDouble.Rows[0].Box, Is.EqualTo(new Aabb(14, 9, 5, 16, 11, 7)));
        Assert.That(placedDouble.Triangles.All(t => (t.B - t.A).Cross(t.C - t.A).Dot(t.A - center) > 0), Is.True);
        Assert.That(ClosedSolid.Classify(placedDouble.Triangles, center, PrimKind.Solid, true), Is.EqualTo(Containment.Inside));

        var placedPacked = reflected.PlaceRows([localRow], localTris, sourceIndex: 1, PlacementPrecision.PackedFloat32);
        Assert.That(placedPacked.Triangles.All(t => t.Packed), Is.True);
        Assert.That(placedPacked.Triangles.All(t => (t.B - t.A).Cross(t.C - t.A).Dot(t.A - center) > 0), Is.True);

        double[] sheared = [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        Assert.That(Frame3.TryFromMatrix(sheared, out var nonRigid), Is.True);
        Assert.That(nonRigid.IsRigid, Is.False);
    }

    [Test]
    public void CoveredOfflineReplayMatchesInProcessRouterAcrossEmptyOccupiedAndRepeatedRotatedReflectedLinks() {
        var (emptySnap, emptyChunks) = BuildSnapshot();
        var emptyResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, emptySnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            emptyChunks);
        Assert.That(emptyResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(emptyResp.Route!.Certified, Has.Count.EqualTo(1));
        Assert.That(emptyResp.Route.Certified[0].Polyline, Is.EqualTo(StraightLine));
        Assert.That(emptyResp.Route.Evidence.ObservationId, Is.EqualTo("obs-20261216-001"));
        Assert.That(emptyResp.Route.Evidence.ObservedAt, Is.EqualTo(FixedObservedAt));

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

        var (occupiedSnap, occupiedChunks) = BuildSnapshot(
            reach: new Aabb(0, -5, 0, 40, 25, 14),
            sources: sources,
            placedSources: placedSources,
            encodedChunks: [sharedBeam]);

        Assert.That(occupiedSnap.Chunks, Has.Count.EqualTo(1));
        Assert.That(occupiedChunks, Has.Count.EqualTo(1));

        var straightResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, occupiedSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute with { CheckPolyline = StraightLine })),
            occupiedChunks);
        Assert.That(straightResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(straightResp.Route!.Certified, Is.Empty);
        Assert.That(straightResp.Route.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(straightResp.Route.Advisory.Single().Obstacle,
            Is.EqualTo(new SubjectExclusion("link-doc", linkB.Placement, "beam-shared")));

        var rotatedHit = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, occupiedSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
                    Clearance: new SweepClearanceRequest([[6, 14.5, 6.5], [10, 14.5, 6.5]], 1.5, 1, 0.25))),
            occupiedChunks);
        Assert.That(rotatedHit.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(rotatedHit.Clearance!.Segments.Single().Verdict, Is.EqualTo("HIT"));
        Assert.That(rotatedHit.Clearance.Segments.Single().Nearest!.LinkInstanceUniqueId, Is.EqualTo("inst-rotated"));

        var detourResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, occupiedSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            occupiedChunks);
        Assert.That(detourResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(detourResp.Route!.Certified, Has.Count.EqualTo(1));
        var detour = detourResp.Route.Certified[0];
        Assert.That(detour.Verdict, Is.EqualTo(RouteVerdict.Clear));
        Assert.That(detour.LengthFt, Is.GreaterThan(28.0));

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

        var jsonSettings = SpaceReplayProtocol.CreateJsonSettings();
        var serialized = JsonConvert.SerializeObject(detourResp, jsonSettings);
        var roundTripped = JsonConvert.DeserializeObject<SpaceReplayResponse>(serialized, jsonSettings);
        Assert.That(roundTripped!.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(roundTripped.Route!.Certified.Single().Polyline, Is.EqualTo(detour.Polyline));
    }

    [Test]
    public void CrossingBoundaryOrCroppedSceneReturnsOutsideReachGapNeverClear() {
        var (snap, chunks) = BuildSnapshot(reach: DefaultReach);

        var outsideRoute = DefaultRoute with { Corridor = [0, 0, 0.5, 32.5, 20, 11.5] };
        var routeGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: outsideRoute)),
            chunks);
        Assert.That(routeGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(routeGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(routeGap.Gap.RegionGap, Is.EqualTo(RegionGap.OutsideReach));
        Assert.That(routeGap.Route, Is.Null);

        var sweepOverflow = new SweepClearanceRequest([[2, 19.5, 6], [10, 19.5, 6]], 1.0, 1.0, 0.5);
        var sweepGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: sweepOverflow)),
            chunks);
        Assert.That(sweepGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(sweepGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        var disjointSnap = snap with {
            Searches = [
                snap.Searches.Single() with { Boxes = [new Aabb(0, 0, 0.5, 10, 20, 11.5), new Aabb(22, 0, 0.5, 32, 20, 11.5)] }
            ]
        };
        var croppedGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, disjointSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            chunks);
        Assert.That(croppedGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(croppedGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
    }

    [Test]
    public void InsideClosedSolidOrOpenShellNeverCertifiesClear() {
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

    private static EncodedGeometryChunk EncodeOpenBox(Aabb box, Aabb? extent) {
        var tris = Box(new(box.MinX, box.MinY, box.MinZ), new(box.MaxX, box.MaxY, box.MaxZ), 0)[..^1];
        return SpaceGeometryChunkCodec.Encode(new ObservationKey("host-doc", "open", "v1", RepresentationKind.NativeMesh), "Ceilings",
            [new PrimRow(0, 703, "open", "Ceilings", PrimKind.Solid, box, tris.Length, Extent: extent)], tris);
    }

    private static SpaceReplayResponse RouteStraightPast(EncodedGeometryChunk chunk) {
        var (snap, chunks) = BuildSnapshot(reach: new Aabb(-10, -30, -10, 40, 40, 40),
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(703, "open", chunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
            ])], encodedChunks: [chunk]);
        return SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute with { CheckPolyline = StraightLine })), chunks);
    }

    [Test]
    public void ReplayKeepsAnOpenShapeWhoseExtentAloneReachesTheCorridor() {
        var outside = new Aabb(12, -20, 5, 16, -10, 7);
        var reaches = RouteStraightPast(EncodeOpenBox(outside, outside with { MaxY = 12 })).Route!;
        Assert.That(reaches.Certified, Is.Empty);
        Assert.That(reaches.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Unknown));
        Assert.That(reaches.Advisory.Single().Obstacle!.SubjectUniqueId, Is.EqualTo("open"));
        Assert.That(RouteStraightPast(EncodeOpenBox(outside, outside with { MaxY = 5 })).Route!.Certified, Has.Count.EqualTo(1));
    }

    [Test]
    public void AChunkCarriesItsExtentAndAnOlderFormatIsRefused() {
        var box = new Aabb(12, 2, 5, 16, 3, 7);
        foreach (var extent in new Aabb?[] { null, box.Expand(1) }) {
            var chunk = EncodeOpenBox(box, extent);
            Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(chunk.Bytes, chunk.Ref, out var decoded, out var error), Is.True, error);
            Assert.That(decoded!.Rows.Single().Extent, Is.EqualTo(extent));
        }
        Assert.Throws<ArgumentException>(() => EncodeOpenBox(box, box with { MaxX = double.PositiveInfinity }));
        Assert.Throws<ArgumentException>(() => EncodeOpenBox(box, box with { MaxX = 13 }));

        var whole = EncodeOpenBox(box, box.Expand(1));
        var at = whole.Bytes.AsSpan().IndexOf([.. BitConverter.GetBytes(11.0), .. BitConverter.GetBytes(1.0), .. BitConverter.GetBytes(4.0)]);
        Assert.That(at, Is.GreaterThan(0), "the extent is stored as written");
        foreach (var (offset, damage) in new (int, byte[])[] { (at, BitConverter.GetBytes(13.0)), (at, BitConverter.GetBytes(double.NaN)), (at - 1, [2]) }) {
            var bytes = whole.Bytes.ToArray();
            damage.CopyTo(bytes, offset);
            var damaged = whole.Ref with { Sha256 = SpaceGeometryChunkCodec.ComputeSha256Hex(bytes) };
            Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(bytes, damaged, out _, out var reason), Is.False);
            Assert.That(reason, Does.Contain("extent"));
        }

        var current = EncodeOpenBox(box, null);
        var old = current.Bytes.ToArray();
        old[4] = 1;
        var oldRef = current.Ref with { Sha256 = SpaceGeometryChunkCodec.ComputeSha256Hex(old) };
        foreach (var stale in new[] { oldRef, oldRef with { FormatVersion = 1 } }) {
            var refused = RouteStraightPast(new(old, stale));
            Assert.That(refused.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.CorruptChunk));
            Assert.That(refused.Gap.Reason, Does.Contain("version 1"));
        }
    }

    [Test]
    public void OmissionsUnloadedLinksIncompatibleRevisionsAndOverviewBoxesRefuseCertification() {
        var (unlocatedSnap, chunks) = BuildSnapshot(omissions: [new Omission(HostPlacement, "missing-wall", CoverageReason.FailedGeometry, null)]);
        var unlocatedGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, unlocatedSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            chunks);
        Assert.That(unlocatedGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(unlocatedGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

        var (partialSnap, _) = BuildSnapshot(
            reach: new Aabb(0, 0, 0, 50, 30, 15),
            omissions: [new Omission(HostPlacement, "partial-elem", CoverageReason.PartialGeometry, new Aabb(45, 25, 0, 48, 28, 3))]);
        var partialGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, partialSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute)),
            chunks);
        Assert.That(partialGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(partialGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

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

        var (overviewSnap, _) = BuildSnapshot(detail: SpaceDetail.Outline);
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

        var ok = SpaceReplay.Execute(req, chunks);
        Assert.That(ok.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(ok.Corridor!.Obstacles.Single().Handle.UniqueId, Is.EqualTo("wall-1"));

        var missing = SpaceReplay.Execute(req, new Dictionary<string, byte[]>());
        Assert.That(missing.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(missing.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.MissingChunk));
        Assert.That(missing.Gap.ChunkSha256, Is.EqualTo(solid.Ref.Sha256));

        var flipped = solid.Bytes.ToArray();
        flipped[^1] ^= 0x01;
        var corruptBit = SpaceReplay.Execute(req, new Dictionary<string, byte[]> { [solid.Ref.Sha256] = flipped });
        Assert.That(corruptBit.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(corruptBit.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.CorruptChunk));

        var truncated = solid.Bytes[..^4];
        var corruptLen = SpaceReplay.Execute(req, new Dictionary<string, byte[]> { [solid.Ref.Sha256] = truncated });
        Assert.That(corruptLen.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(corruptLen.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.CorruptChunk));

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

        var routeResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: DefaultRoute with { CheckPolyline = StraightLine })),
            chunks);
        Assert.That(routeResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(routeResp.Route!.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(routeResp.Route.Advisory.Single().Obstacle!.SubjectUniqueId, Is.EqualTo("packed-solid"));
    }
}
