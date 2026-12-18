using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.MemoryMappedFiles;
using System.Numerics;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Ifc;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Portable deterministic proofs for <see cref="IfcFastReader" /> and <see cref="IfcSpaceAdapter" />:
///     1) Known geometry across IfcPolygonalFaceSet, IfcTriangulatedFaceSet, IfcFacetedBrep, convex quads,
///        and concave L-shaped ear-clipping (proving a concave notch stays open, unlike naive fan triangulation).
///     2) Units (SI METRE, MILLI METRE, IFCCONVERSIONBASEDUNIT + IFCMEASUREWITHUNIT FOOT/INCH/custom, unresolved unit)
///        and nested IFCLOCALPLACEMENT + rigid Revit link transforms (identity, 90 deg rotation, reflection).
///     3) Repeated/rotated/reflected placements share identical source-local PESG v1 chunks.
///     4) Scoped snapshot construction filters out-of-scope elements (no whole-building frame copy).
///     5) Strict identity &amp; trust separation from Revit identities/versions/native clearance/write authority.
///     6) Unsupported shapes, voids, mixed products, unclaimed shapes, unresolved placements, duplicate GlobalIds,
///        and malformed records never report CLEAR in SpaceReplay while Scene stays usable with honest completeness.
///     7) One scoped snapshot drives BOTH a real PSC1 picture and nontrivial spatial queries (Sweep, Probe, Slice,
///        Census, Corridor) over the exact same evidence.
/// </summary>
[TestFixture]
public sealed class SpaceIfcReaderTests {
    private static readonly DocumentOpenFence HostFence = new("inc-ifc-1", "open-host-1", 0);
    private static readonly DocumentOpenFence LinkFence = new("inc-ifc-1", "open-link-1", 0);
    private static readonly DateTime FixedObservedAt = new(2026, 12, 18, 12, 0, 0, DateTimeKind.Utc);
    private static readonly Frame3 Rotated90At10_4 = new(
        new Vec3(10, 4, 0), new Vec3(0, 1, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1));
    private static readonly Frame3 ReflectedAt30 = new(
        new Vec3(30, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, 0, 1));

    private static IfcHostBinding MakeHost(IReadOnlyList<IfcHostElement>? hostElements = null) => new(
        HostDocumentKey: "host-doc",
        HostFence: HostFence,
        HostRevision: 11,
        HostVersion: "host-ver-1",
        ObservedAt: FixedObservedAt,
        HostName: "host-model",
        HostOpenWorksets: "",
        HostSdkSource: "local",
        HostElements: hostElements,
        Levels: new SceneLevels(
            [new SceneLevelSource(0, "host-doc", null, "host-model", "loaded", 1, [], null)],
            [new SceneLevelPlane([0, 0, 0], [0, 0, 1], [new SceneLevelMember(0, 10, "lvl-0", "Level 1", 0, true, null)])],
            new SceneLevelWork(0.1, 0, 0)));

    private static IfcLinkPlacementBinding MakeLink(string linkUid, long instanceId, Frame3 toHost, string docKey = "ifc-link-doc") => new(
        LinkUniqueId: linkUid,
        LinkInstanceId: instanceId,
        LinkDocumentKey: docKey,
        LinkRevitVersion: "revit-link-ver-42",
        LinkChangeRevision: 7,
        LinkFence: LinkFence,
        ToHost: toHost,
        LinkName: "struct-ifc-link",
        OpenWorksets: "",
        LinkSdkSource: "ifc-link-path");

    private static byte[] Utf8(string s) => Encoding.UTF8.GetBytes(s);

    private static string StepEnvelope(string unitSection, string bodySection, string schema = "IFC4") => $"""
        ISO-10303-21;
        HEADER;
        FILE_DESCRIPTION(('Test'),'2;1');
        FILE_NAME('test.ifc','2026-12-18T00:00:00',(''),(''),'','','');
        FILE_SCHEMA(('{schema}'));
        ENDSEC;
        DATA;
        {unitSection}
        {bodySection}
        ENDSEC;
        END-ISO-10303-21;
        """;

    private const string FootUnit = """
        #1=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
        #2=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#1);
        #3=IFCCONVERSIONBASEDUNIT(#4,.LENGTHUNIT.,'FOOT',#2);
        #5=IFCUNITASSIGNMENT((#3));
        """;

    private const string MeterUnit = """
        #1=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
        #5=IFCUNITASSIGNMENT((#1));
        """;

    private const string MillimeterUnit = """
        #1=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
        #5=IFCUNITASSIGNMENT((#1));
        """;

    /// <summary>Builds a box [x0..x1] x [y0..y1] x [z0..z1] as an IfcPolygonalFaceSet (6 quads = 12 triangles).</summary>
    private static string PolygonalBox(int baseId, string ifcClass, string globalId, int placementId, double x0, double y0, double z0, double x1, double y1, double z1) => $"""
        #{baseId}=IFCCARTESIANPOINTLIST3D((({x0},{y0},{z0}),({x1},{y0},{z0}),({x1},{y1},{z0}),({x0},{y1},{z0}),({x0},{y0},{z1}),({x1},{y0},{z1}),({x1},{y1},{z1}),({x0},{y1},{z1})));
        #{baseId + 1}=IFCINDEXEDPOLYGONALFACE((1,4,3,2));
        #{baseId + 2}=IFCINDEXEDPOLYGONALFACE((5,6,7,8));
        #{baseId + 3}=IFCINDEXEDPOLYGONALFACE((1,2,6,5));
        #{baseId + 4}=IFCINDEXEDPOLYGONALFACE((2,3,7,6));
        #{baseId + 5}=IFCINDEXEDPOLYGONALFACE((3,4,8,7));
        #{baseId + 6}=IFCINDEXEDPOLYGONALFACE((4,1,5,8));
        #{baseId + 7}=IFCPOLYGONALFACESET(#{baseId},.T.,(#{baseId + 1},#{baseId + 2},#{baseId + 3},#{baseId + 4},#{baseId + 5},#{baseId + 6}),$);
        #{baseId + 8}=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#{baseId + 7}));
        #{baseId + 9}=IFCPRODUCTDEFINITIONSHAPE($,$,(#{baseId + 8}));
        #{baseId + 10}={ifcClass}('{globalId}',$,'Box',$,$,{(placementId > 0 ? $"#{placementId}" : "$")},#{baseId + 9},$);
        """;

    private static Triangle3[] SolidBoxTris(Aabb b) {
        var p000 = new Vec3(b.MinX, b.MinY, b.MinZ); var p100 = new Vec3(b.MaxX, b.MinY, b.MinZ);
        var p010 = new Vec3(b.MinX, b.MaxY, b.MinZ); var p110 = new Vec3(b.MaxX, b.MaxY, b.MinZ);
        var p001 = new Vec3(b.MinX, b.MinY, b.MaxZ); var p101 = new Vec3(b.MaxX, b.MinY, b.MaxZ);
        var p011 = new Vec3(b.MinX, b.MaxY, b.MaxZ); var p111 = new Vec3(b.MaxX, b.MaxY, b.MaxZ);
        return [
            new(p000, p010, p110), new(p000, p110, p100), new(p001, p101, p111), new(p001, p111, p011),
            new(p000, p100, p101), new(p000, p101, p001), new(p010, p011, p111), new(p010, p111, p110),
            new(p000, p001, p011), new(p000, p011, p010), new(p100, p110, p111), new(p100, p111, p101)
        ];
    }

    [Test]
    public void KnownGeometry_PolygonalTriangulatedFacetedBrep_AndConcaveEarClipping() {
        // 1) Concave L-shaped horizontal slab (6 vertices in XY plane at z=10, notch in [2..4]x[2..4]):
        //    (0,0)->(4,0)->(4,2)->(2,2)->(2,4)->(0,4). Naive fan from (0,0) would cover (3,3) inside the notch!
        // 2) IfcTriangulatedFaceSet with PnIndex remapping.
        // 3) IfcFacetedBrep (one triangle face via IfcClosedShell -> IfcFace -> IfcFaceOuterBound -> IfcPolyLoop).
        var step = StepEnvelope(FootUnit, """
            #100=IFCCARTESIANPOINTLIST3D(((0,0,10),(4,0,10),(4,2,10),(2,2,10),(2,4,10),(0,4,10)));
            #101=IFCINDEXEDPOLYGONALFACE((1,2,3,4,5,6));
            #102=IFCPOLYGONALFACESET(#100,.F.,(#101),$);
            #103=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#102));
            #104=IFCPRODUCTDEFINITIONSHAPE($,$,(#103));
            #105=IFCSLAB('GLB_CONCAVE_L_SLAB_001',$,'LSlab',$,$,$,#104,$);

            #200=IFCCARTESIANPOINTLIST3D(((99,99,99),(10,0,5),(12,0,5),(12,2,5)));
            #201=IFCTRIANGULATEDFACESET(#200,$,.F.,((1,2,3)),(2,3,4));
            #202=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#201));
            #203=IFCPRODUCTDEFINITIONSHAPE($,$,(#202));
            #204=IFCBEAM('GLB_TRI_PNINDEX_000002',$,'TriBeam',$,$,$,#203,$);

            #300=IFCCARTESIANPOINT((20,0,8));
            #301=IFCCARTESIANPOINT((22,0,8));
            #302=IFCCARTESIANPOINT((20,2,8));
            #303=IFCPOLYLOOP((#300,#301,#302));
            #304=IFCFACEOUTERBOUND(#303,.T.);
            #305=IFCFACE((#304));
            #306=IFCCLOSEDSHELL((#305));
            #307=IFCFACETEDBREP(#306);
            #308=IFCSHAPEREPRESENTATION($,'Body','Brep',(#307));
            #309=IFCPRODUCTDEFINITIONSHAPE($,$,(#308));
            #310=IFCCOLUMN('GLB_BREP_COL_000000003',$,'BrepCol',$,$,$,#309,$);
            """);

        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);
        Assert.That(parsed.CoverageComplete, Is.True);
        Assert.That(parsed.GeometryExact, Is.True);
        Assert.That(parsed.Elements.Length, Is.EqualTo(3));
        Assert.That(parsed.ConcaveNgonsEarClipped, Is.EqualTo(1));
        Assert.That(parsed.FallbackFanNgons, Is.EqualTo(0));

        // Verify exact source-local bounds of all three bodies.
        var byGid = parsed.Elements.ToDictionary(e => e.GlobalId);
        Assert.That(byGid["GLB_CONCAVE_L_SLAB_001"].TriangleCount, Is.EqualTo(4));
        Assert.That(byGid["GLB_TRI_PNINDEX_000002"].LocalBox, Is.EqualTo(new Aabb(10, 0, 5, 12, 2, 5)));
        Assert.That(byGid["GLB_BREP_COL_000000003"].LocalBox, Is.EqualTo(new Aabb(20, 0, 8, 22, 2, 8)));

        // Independently probe through Pe.Space:
        // - Vertical probe at (1, 1, 5) with MaxDistanceFt=10 (column Z=[-5..15]) MUST hit the L-slab at z = 10 ft.
        // - Vertical probe at (3, 3, 5) lies inside the concave notch -> MUST miss (Ceiling == null)!
        var scoped = IfcSpaceAdapter.BuildScopedSnapshot(
            parsed, MakeHost(), [MakeLink("link-1", 5001, Frame3.Identity)], [new Aabb(-2, -2, -6, 25, 10, 20)]);

        var hitResp = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe,
                Probe: new ProbeRequest(new Region("box", Box: [-1, -1, -5, 24, 9, 20]), [1, 1, 5], MaxDistanceFt: 10))),
            scoped.Chunks);
        Assert.That(hitResp.Status, Is.EqualTo(SpaceReplayStatus.Answered), hitResp.Gap?.Reason);
        Assert.That(hitResp.Probe!.Ceiling, Is.Not.Null);
        Assert.That(hitResp.Probe.Ceiling!.Z, Is.EqualTo(10.0).Within(1e-4));
        Assert.That(hitResp.Probe.Ceiling.Handle.UniqueId, Is.EqualTo("ifc:GLB_CONCAVE_L_SLAB_001"));

        var notchResp = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe,
                Probe: new ProbeRequest(new Region("box", Box: [-1, -1, -5, 24, 9, 20]), [3, 3, 5], MaxDistanceFt: 10))),
            scoped.Chunks);
        Assert.That(notchResp.Status, Is.EqualTo(SpaceReplayStatus.Answered), notchResp.Gap?.Reason);
        Assert.That(notchResp.Probe!.Ceiling, Is.Null, "Ear-clipped concave L-slab must leave its notch empty.");
    }

    [Test]
    public void UnitsAndNestedLocalPlacements_ConvertToExactSourceLocalFeet() {
        // Custom conversion unit: 1 CUSTOM = 0.5 METRE (proves IFCMEASUREWITHUNIT factor is read, not guessed by name).
        // Parent placement at (2, 0, 0) rotated 90 deg CCW around Z (+X -> +Y, +Y -> -X).
        // Child placement at local (0, 4, 2) -> parent-world = (2 - 4, 0 + 0, 2) = (-2, 0, 2) in CUSTOM units.
        // Box vertex (0..2, 0..2, 0..2) in child local -> in CUSTOM world:
        //   min = (-4, 0, 2), max = (-2, 2, 4) -> in feet = * (0.5 / 0.3048).
        var customUnits = """
            #1=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
            #2=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.5),#1);
            #3=IFCCONVERSIONBASEDUNIT(#4,.LENGTHUNIT.,'HALF_METRE',#2);
            #5=IFCUNITASSIGNMENT((#3));
            """;
        var body = """
            #10=IFCCARTESIANPOINT((2,0,0));
            #11=IFCDIRECTION((0,0,1));
            #12=IFCDIRECTION((0,1,0));
            #13=IFCAXIS2PLACEMENT3D(#10,#11,#12);
            #14=IFCLOCALPLACEMENT($,#13);
            #15=IFCCARTESIANPOINT((0,4,2));
            #16=IFCAXIS2PLACEMENT3D(#15,$,$);
            #17=IFCLOCALPLACEMENT(#14,#16);
            """ + PolygonalBox(20, "IFCBEAM", "GLB_CUSTOM_UNIT_000001", 17, 0, 0, 0, 2, 2, 2);

        var parsed = IfcFastReader.Parse(Utf8(StepEnvelope(customUnits, body)), threads: 1);
        var scale = 0.5 / 0.3048;
        Assert.That(parsed.Identity.LengthUnitResolved, Is.True);
        Assert.That(parsed.Identity.LengthUnit, Is.EqualTo("HALF_METRE"));
        Assert.That(parsed.Identity.FeetPerUnit, Is.EqualTo(scale).Within(1e-12));
        Assert.That(parsed.Elements.Length, Is.EqualTo(1));

        var box = parsed.Elements[0].LocalBox;
        Assert.That(box.MinX, Is.EqualTo(-4.0 * scale).Within(1e-4));
        Assert.That(box.MaxX, Is.EqualTo(-2.0 * scale).Within(1e-4));
        Assert.That(box.MinY, Is.EqualTo(0.0).Within(1e-4));
        Assert.That(box.MaxY, Is.EqualTo(2.0 * scale).Within(1e-4));
        Assert.That(box.MinZ, Is.EqualTo(2.0 * scale).Within(1e-4));
        Assert.That(box.MaxZ, Is.EqualTo(4.0 * scale).Within(1e-4));

        // Also check MILLI METRE (1000 mm = 1/0.3048 ft).
        var mmBody = PolygonalBox(20, "IFCBEAM", "GLB_MM_BEAM_0000000001", 0, 0, 0, 0, 304.8, 609.6, 914.4);
        var mmParsed = IfcFastReader.Parse(Utf8(StepEnvelope(MillimeterUnit, mmBody)), threads: 1);
        Assert.That(mmParsed.Identity.LengthUnitResolved, Is.True);
        Assert.That(mmParsed.Elements[0].LocalBox.MaxX, Is.EqualTo(1.0).Within(1e-5));
        Assert.That(mmParsed.Elements[0].LocalBox.MaxY, Is.EqualTo(2.0).Within(1e-5));
        Assert.That(mmParsed.Elements[0].LocalBox.MaxZ, Is.EqualTo(3.0).Within(1e-5));
    }

    [Test]
    public void RepeatedRotatedAndReflectedPlacements_ShareSourceLocalChunks_AndPlaceAccurately() {
        // Single IFC beam in source-local feet: [0..4] x [0..2] x [5..7].
        var step = StepEnvelope(FootUnit, PolygonalBox(20, "IFCBEAM", "GLB_SHARED_BEAM_000001", 0, 0, 0, 5, 4, 2, 7));
        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);
        Assert.That(parsed.CoverageComplete, Is.True);

        // Place the same IFC link THREE times:
        //  1) Identity -> [0..4] x [0..2] x [5..7]
        //  2) Rotated 90 deg CCW around Z at (10, 4, 0): (x,y) -> (10-y, 4+x) -> [8..10] x [4..8] x [5..7]
        //  3) Reflected across X at x=30: (x,y) -> (30-x, y) -> [26..30] x [0..2] x [5..7]
        var placements = new[] {
            MakeLink("link-id", 1001, Frame3.Identity),
            MakeLink("link-rot", 1002, Rotated90At10_4),
            MakeLink("link-ref", 1003, ReflectedAt30)
        };
        var scope = new Aabb(-2, -2, 0, 35, 12, 12);
        var scoped = IfcSpaceAdapter.BuildScopedSnapshot(parsed, MakeHost(), placements, [scope]);

        Assert.That(scoped.ScopedElementPlacements, Is.EqualTo(3));
        Assert.That(scoped.DistinctChunksEncoded, Is.EqualTo(1), "All three placements must share one source-local PESG chunk.");
        Assert.That(scoped.SharedChunkReferences, Is.EqualTo(2));
        Assert.That(scoped.Chunks.Count, Is.EqualTo(1));

        // Verify all three placed elements reference the exact same chunk SHA-256.
        var shas = scoped.Snapshot.Sources.Skip(1).Select(s => s.Elements[0].ChunkSha256).Distinct().ToArray();
        Assert.That(shas.Length, Is.EqualTo(1));

        // Verify corridor query finds all 3 obstacles at their independently computed host boxes.
        var corrResp = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor,
                Corridor: new CorridorQueryRequest([-1, -1, 1, 34, 11, 11]))),
            scoped.Chunks);
        Assert.That(corrResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(corrResp.Corridor!.Obstacles.Count, Is.EqualTo(3));

        var byLink = corrResp.Corridor.Obstacles.ToDictionary(o => o.Placement.LinkUniqueId!);
        Assert.That(byLink["link-id"].Box, Is.EqualTo(new Aabb(0, 0, 5, 4, 2, 7)));
        Assert.That(byLink["link-rot"].Box, Is.EqualTo(new Aabb(8, 4, 5, 10, 8, 7)));
        Assert.That(byLink["link-ref"].Box, Is.EqualTo(new Aabb(26, 0, 5, 30, 2, 7)));
    }

    [Test]
    public void ScopedSnapshot_FiltersOutOfScopeElements_AndKeepsIdentityAndAuthorityDistinct() {
        var sb = new StringBuilder();
        for (var i = 0; i < 10; i++) {
            var x0 = i * 20.0;
            sb.AppendLine(PolygonalBox(100 + (i * 20), "IFCBEAM", $"GLB_ROW_BEAM_{i:000000000}", 0, x0, 0, 8, x0 + 4, 2, 10));
        }
        var parsed = IfcFastReader.Parse(Utf8(StepEnvelope(FootUnit, sb.ToString())), threads: 2);
        Assert.That(parsed.Elements.Length, Is.EqualTo(10));

        // Scope only covers X = [35..65] -> only elements i=2 ([40..44]) and i=3 ([60..64]) overlap!
        var scope = new Aabb(35, -5, 0, 65, 10, 15);
        var scoped = IfcSpaceAdapter.BuildScopedSnapshot(parsed, MakeHost(), [MakeLink("link-a", 7001, Frame3.Identity)], [scope]);

        Assert.That(scoped.ScopedElementPlacements, Is.EqualTo(2));
        Assert.That(scoped.DistinctChunksEncoded, Is.EqualTo(2));
        Assert.That(scoped.Snapshot.RuleVersion, Is.EqualTo(IfcSpaceAdapter.UnverifiedRuleVersion));
        Assert.That(scoped.Fallback.CanAuthorizeNativeClearanceOrWrite, Is.False);

        // Check strict identity separation: ElementId=0, SubjectUniqueId="ifc:...", Version carries both Revit & IFC SHA.
        var ifcSource = scoped.Snapshot.Sources[1];
        Assert.That(ifcSource.Kind, Is.EqualTo(SourceKind.IfcLink));
        Assert.That(ifcSource.Elements.All(e => e.ElementId == 0), Is.True);
        Assert.That(ifcSource.Elements.All(e => e.SubjectUniqueId.StartsWith(IfcSpaceAdapter.SubjectPrefix, StringComparison.Ordinal)), Is.True);
        var ifcObs = scoped.Snapshot.Basis.Sources[1];
        Assert.That(ifcObs.Revision.Version, Does.Contain("revit:revit-link-ver-42").And.Contain($"ifc:{parsed.Identity.FileSha256}"));
        Assert.That(ifcObs.Revision.Basis!.Source, Does.StartWith(IfcSpaceAdapter.UnverifiedBasisSourcePrefix));

        // Prove unverified IFC source CANNOT pass SourceObservations.SameSources against a native Revit SourceObservation!
        var nativeRevitLinkObs = new SourceObservation(
            ifcObs.Placement, ifcObs.DocumentKey,
            new SourceRevision(RevisionKind.Observed, 7, "revit-link-ver-42", null, LinkFence,
                new DocumentBasisRef("ifc-link-doc", "link", LinkFence, 7)),
            Frame3.Identity.ToMatrix(), SceneSourceState.Loaded, "");
        Assert.That(SourceObservations.SameSources(scoped.Snapshot.Basis.Sources, [scoped.Snapshot.Basis.Sources[0], nativeRevitLinkObs]), Is.False);

        // Queries outside scope fail closed with OutsideReach.
        var outside = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor,
                Corridor: new CorridorQueryRequest([0, 0, 5, 10, 5, 12]))),
            scoped.Chunks);
        Assert.That(outside.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(outside.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        // PointContainment against IFC mesh returns Unknown (never falsely certifies Inside on unverified surface mesh).
        var contain = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment,
                Containment: new PointContainmentRequest([42, 1, 9]))),
            scoped.Chunks);
        Assert.That(contain.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(contain.Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Unknown));
    }

    [Test]
    public void UnsupportedShapesVoidsAndOmissions_NeverReportClear_WhileSceneStaysHonest() {
        // Case A: Unsupported IFCEXTRUDEDAREASOLID alongside a valid beam -> Sweep MUST return Gap(Omitted), never CLEAR!
        var withUnsupported = StepEnvelope(FootUnit,
            PolygonalBox(20, "IFCBEAM", "GLB_VALID_BEAM_0000001", 0, 0, 0, 8, 4, 2, 10) + """
            #90=IFCEXTRUDEDAREASOLID($,$,$,10.);
            #91=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#90));
            #92=IFCPRODUCTDEFINITIONSHAPE($,$,(#91));
            #93=IFCWALL('GLB_UNSUP_WALL_0000002',$,'Wall',$,$,$,#92,$);
            """);
        var parsedA = IfcFastReader.Parse(Utf8(withUnsupported), threads: 1);
        Assert.That(parsedA.CoverageComplete, Is.False);
        Assert.That(parsedA.UnsupportedGeometryCounts["IFCEXTRUDEDAREASOLID"], Is.EqualTo(1));
        Assert.That(parsedA.SkippedElements.Length, Is.EqualTo(1));
        Assert.That(parsedA.SkippedElements[0].Reason, Is.EqualTo(IfcSkipReason.UnsupportedGeometry));
        Assert.That(IfcSpaceAdapter.AssessFallback(parsedA).NeedsNativeFallbackForFullCoverage, Is.True);

        var scopedA = IfcSpaceAdapter.BuildScopedSnapshot(parsedA, MakeHost(), [MakeLink("link-u", 2001, Frame3.Identity)], [new Aabb(-5, -5, 0, 20, 20, 15)]);
        var sweepClearAttempt = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scopedA.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                Sweep: new SweepRequest(new Region("box", Box: [-5, -5, 0, 20, 20, 15]), [[10, 10, 5], [15, 10, 5]], 1.0, 1.0, 0.0))),
            scopedA.Chunks);
        Assert.That(sweepClearAttempt.Status, Is.EqualTo(SpaceReplayStatus.Gap), "Must NEVER report CLEAR through missing/unsupported geometry.");
        Assert.That(sweepClearAttempt.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

        // Scene still renders the valid beam AND honestly discloses Limited completeness!
        var sceneA = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scopedA.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([], 0, SceneContextRepresentation.Meshes, Bounds: new Aabb(-2, -2, 0, 10, 10, 12)))),
            scopedA.Chunks);
        Assert.That(sceneA.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sceneA.Scene!.Artifact.Scene.Completeness.Complete, Is.False);
        Assert.That(sceneA.Scene.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));

        // Case B: Degenerate/overlapping inner void -> fails closed to outer-only approximation,
        //         GeometryExact == false, Sweep withheld, Scene Approximate!
        var withDegenerateVoid = StepEnvelope(FootUnit, """
            #100=IFCCARTESIANPOINTLIST3D(((0,0,8),(6,0,8),(6,6,8),(0,6,8),(2,2,8),(2,2,8),(2,2,8)));
            #101=IFCINDEXEDPOLYGONALFACEWITHVOIDS((1,2,3,4),((5,6,7)));
            #102=IFCPOLYGONALFACESET(#100,.F.,(#101),$);
            #103=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#102));
            #104=IFCPRODUCTDEFINITIONSHAPE($,$,(#103));
            #105=IFCSLAB('GLB_VOID_SLAB_00000001',$,'VoidSlab',$,$,$,#104,$);
            """);
        var parsedB = IfcFastReader.Parse(Utf8(withDegenerateVoid), threads: 1);
        Assert.That(parsedB.CoverageComplete, Is.True);
        Assert.That(parsedB.GeometryExact, Is.False);
        Assert.That(parsedB.FacesWithVoidsOuterOnly, Is.EqualTo(1));
        Assert.That(parsedB.Elements[0].HasApproximatedFaces, Is.True);

        var scopedB = IfcSpaceAdapter.BuildScopedSnapshot(parsedB, MakeHost(), [MakeLink("link-v", 2002, Frame3.Identity)], [new Aabb(-2, -2, 0, 10, 10, 12)]);
        var sweepB = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scopedB.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                Sweep: new SweepRequest(new Region("box", Box: [-2, -2, 0, 10, 10, 12]), [[2, 2, 4], [4, 4, 10]], 0.5, 0.5, 0.0))),
            scopedB.Chunks);
        Assert.That(sweepB.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(sweepB.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

        var sceneB = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scopedB.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([], 0, SceneContextRepresentation.Meshes, Bounds: new Aabb(-1, -1, 0, 8, 8, 11)))),
            scopedB.Chunks);
        Assert.That(sceneB.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sceneB.Scene!.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Approximate));
        Assert.That(sceneB.Scene.Artifact.Scene.Completeness.ApproximateElements, Is.GreaterThanOrEqualTo(1));

        // Case C: Unresolved length unit, duplicate GlobalId, and IFCRELVOIDSELEMENT each fail closed!
        var unresolvedUnit = StepEnvelope("", PolygonalBox(20, "IFCBEAM", "GLB_NO_UNIT_0000000001", 0, 0, 0, 0, 1, 1, 1));
        var parsedC = IfcFastReader.Parse(Utf8(unresolvedUnit), threads: 1);
        Assert.That(parsedC.Identity.LengthUnitResolved, Is.False);
        Assert.That(parsedC.CoverageComplete, Is.False);
        Assert.That(IfcSpaceAdapter.AssessFallback(parsedC).CanUseDirectIfcForExploration, Is.False);

        var dupGid = StepEnvelope(FootUnit,
            PolygonalBox(20, "IFCBEAM", "GLB_DUP_ID_00000000001", 0, 0, 0, 0, 2, 2, 2)
            + PolygonalBox(50, "IFCBEAM", "GLB_DUP_ID_00000000001", 0, 4, 0, 0, 6, 2, 2));
        var parsedD = IfcFastReader.Parse(Utf8(dupGid), threads: 1);
        Assert.That(parsedD.DuplicateGlobalIdCount, Is.EqualTo(2));
        Assert.That(parsedD.CoverageComplete, Is.False);
        var scopedD = IfcSpaceAdapter.BuildScopedSnapshot(parsedD, MakeHost(), [MakeLink("link-d", 2003, Frame3.Identity)], [new Aabb(-1, -1, -1, 10, 10, 10)]);
        var corrD = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scopedD.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0, 0, 0, 8, 8, 8]))),
            scopedD.Chunks);
        Assert.That(corrD.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(corrD.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

        // Case D: Mixed product (PolygonalFaceSet + ExtrudedAreaSolid), Unclaimed shape, Unresolved placement,
        //         IFCRELVOIDSELEMENT, IFCMAPPEDITEM, and truncated STEP record all fail closed!
        var cases = new (string Name, string Step)[] {
            ("MixedSupportedAndUnsupported", StepEnvelope(FootUnit, """
                #10=IFCCARTESIANPOINTLIST3D(((0,0,5),(2,0,5),(0,2,5)));
                #11=IFCINDEXEDPOLYGONALFACE((1,2,3));
                #12=IFCPOLYGONALFACESET(#10,.F.,(#11),$);
                #13=IFCEXTRUDEDAREASOLID($,$,$,5.);
                #14=IFCSHAPEREPRESENTATION($,'Body','Mixed',(#12,#13));
                #15=IFCPRODUCTDEFINITIONSHAPE($,$,(#14));
                #16=IFCBEAM('GLB_MIXED_BEAM_0000001',$,'Mixed',$,$,$,#15,$);
                """)),
            ("UnclaimedShapeClass", StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "GLB_OK_BEAM_0000000001", 0, 0, 0, 5, 2, 2, 7) + """
                #90=IFCSHAPEREPRESENTATION($,'Body','Tessellation',());
                #91=IFCPRODUCTDEFINITIONSHAPE($,$,(#90));
                #92=IFCCUSTOMUNKNOWNPRODUCT('GLB_UNKNOWN_CLASS_0001',$,'Custom',$,$,$,#91,$);
                """)),
            ("UnresolvedPlacement", StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "GLB_BAD_PLACE_00000001", 9999, 0, 0, 5, 2, 2, 7))),
            ("BooleanVoidRelation", StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "GLB_VOIDED_WALL_000001", 0, 0, 0, 5, 2, 2, 7) + """
                #90=IFCRELVOIDSELEMENT('GLB_REL_VOID_000000001',$,$,$,#30,#91);
                """)),
            ("VoidPropagatedThroughAggregates", StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBUILDINGELEMENTPART", "GLB_WALL_LAYER_0000001", 0, 0, 0, 5, 2, 2, 7) + """
                #80=IFCWALL('GLB_PARENT_WALL_000001',$,'Wall',$,$,$,$,$);
                #81=IFCRELAGGREGATES('GLB_REL_AGG_0000000001',$,$,$,#80,(#30));
                #90=IFCRELVOIDSELEMENT('GLB_REL_VOID_000000002',$,$,$,#80,#91);
                """)),
            ("BooleanClippingResult", StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "GLB_BOOL_HOST_00000001", 0, 0, 0, 5, 2, 2, 7) + """
                #90=IFCBOOLEANCLIPPINGRESULT(.DIFFERENCE.,#91,#92);
                """)),
            ("TruncatedRecord", StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "GLB_TRUNC_BEAM_0000001", 0, 0, 0, 5, 2, 2, 7)) + "\n#999=IFCBEAM('UNTERMINATED"),
        };

        foreach (var (name, stepText) in cases) {
            var p = IfcFastReader.Parse(Utf8(stepText), threads: 1);
            Assert.That(p.CoverageComplete, Is.False, $"{name} must not claim CoverageComplete.");
            Assert.That(IfcSpaceAdapter.AssessFallback(p).NeedsNativeFallbackForFullCoverage, Is.True, $"{name} must require native fallback.");
            if (name == "VoidPropagatedThroughAggregates") {
                Assert.That(p.ProductsAffectedByVoids, Is.EqualTo(1));
                Assert.That(p.Elements[0].HasUnsupportedItems, Is.True, "Aggregated child layer of voided wall must be flagged.");
            }
            var sc = IfcSpaceAdapter.BuildScopedSnapshot(p, MakeHost(), [MakeLink($"link-{name}", 3001, Frame3.Identity)], [new Aabb(-2, -2, 0, 12, 12, 12)]);
            var r = SpaceReplay.Execute(new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion, sc.Snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([5, 5, 1, 10, 10, 10]))),
                sc.Chunks);
            Assert.That(r.Status, Is.EqualTo(SpaceReplayStatus.Gap), $"{name} must refuse clearance/corridor queries.");
            Assert.That(r.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted), $"{name} must report Omitted gap.");
        }
    }

    [Test]
    public void FacesWithVoidsAndSurfaceModels_TriangulateHolesExactly_AndPassProbeThroughHole() {
        // 1) IfcIndexedPolygonalFaceWithVoids: [0..6]x[0..6] slab at z=8 with [2..4]x[2..4] square hole.
        // 2) IfcShellBasedSurfaceModel (IfcOpenShell -> IfcFace with outer + inner IfcFaceBound hole) at X=[10..16], Y=[0..6], z=8.
        // 3) IfcFaceBasedSurfaceModel (IfcConnectedFaceSet) quad at X=[20..24], Y=[0..4], z=8.
        var step = StepEnvelope(FootUnit, """
            #100=IFCCARTESIANPOINTLIST3D(((0,0,8),(6,0,8),(6,6,8),(0,6,8),(2,2,8),(4,2,8),(4,4,8),(2,4,8)));
            #101=IFCINDEXEDPOLYGONALFACEWITHVOIDS((1,2,3,4),((5,6,7,8)));
            #102=IFCPOLYGONALFACESET(#100,.F.,(#101),$);
            #103=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#102));
            #104=IFCPRODUCTDEFINITIONSHAPE($,$,(#103));
            #105=IFCSLAB('GLB_EXACT_HOLE_SLAB_01',$,'HoleSlab',$,$,$,#104,$);

            #200=IFCCARTESIANPOINT((10,0,8));
            #201=IFCCARTESIANPOINT((16,0,8));
            #202=IFCCARTESIANPOINT((16,6,8));
            #203=IFCCARTESIANPOINT((10,6,8));
            #204=IFCCARTESIANPOINT((12,2,8));
            #205=IFCCARTESIANPOINT((14,2,8));
            #206=IFCCARTESIANPOINT((14,4,8));
            #207=IFCCARTESIANPOINT((12,4,8));
            #208=IFCPOLYLOOP((#200,#201,#202,#203));
            #209=IFCPOLYLOOP((#204,#205,#206,#207));
            #210=IFCFACEOUTERBOUND(#208,.T.);
            #211=IFCFACEBOUND(#209,.T.);
            #212=IFCFACE((#210,#211));
            #213=IFCOPENSHELL((#212));
            #214=IFCSHELLBASEDSURFACEMODEL((#213));
            #215=IFCSHAPEREPRESENTATION($,'Body','SurfaceModel',(#214));
            #216=IFCPRODUCTDEFINITIONSHAPE($,$,(#215));
            #217=IFCSLAB('GLB_OPENSHELL_HOLE_002',$,'OpenShellHole',$,$,$,#216,$);

            #300=IFCCARTESIANPOINT((20,0,8));
            #301=IFCCARTESIANPOINT((24,0,8));
            #302=IFCCARTESIANPOINT((24,4,8));
            #303=IFCCARTESIANPOINT((20,4,8));
            #304=IFCPOLYLOOP((#300,#301,#302,#303));
            #305=IFCFACEOUTERBOUND(#304,.T.);
            #306=IFCFACE((#305));
            #307=IFCCONNECTEDFACESET((#306));
            #308=IFCFACEBASEDSURFACEMODEL((#307));
            #309=IFCSHAPEREPRESENTATION($,'Body','SurfaceModel',(#308));
            #310=IFCPRODUCTDEFINITIONSHAPE($,$,(#309));
            #311=IFCEQUIPMENTELEMENT('GLB_FACEBASED_EQ_00003',$,'Equip',$,$,$,#310,$);
            """);

        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);
        Assert.That(parsed.CoverageComplete, Is.True);
        Assert.That(parsed.GeometryExact, Is.True);
        Assert.That(parsed.Elements.Length, Is.EqualTo(3));
        Assert.That(parsed.FacesWithVoidsTriangulated, Is.EqualTo(2));
        Assert.That(parsed.FacesWithVoidsOuterOnly, Is.EqualTo(0));

        var scoped = IfcSpaceAdapter.BuildScopedSnapshot(
            parsed, MakeHost(), [MakeLink("link-holes", 6001, Frame3.Identity)], [new Aabb(-2, -2, -6, 28, 10, 18)]);

        // Probe through BOTH holes must miss (Ceiling == null); probes on rims must hit z = 8!
        foreach (var (x, y, expectHit) in new[] { (3.0, 3.0, false), (1.0, 1.0, true), (13.0, 3.0, false), (11.0, 1.0, true), (22.0, 2.0, true) }) {
            var resp = SpaceReplay.Execute(new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe,
                    Probe: new ProbeRequest(new Region("box", Box: [-1, -1, -5, 27, 9, 17]), [x, y, 4], MaxDistanceFt: 8))),
                scoped.Chunks);
            Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Answered), resp.Gap?.Reason);
            if (expectHit) {
                Assert.That(resp.Probe!.Ceiling, Is.Not.Null, $"Expected hit at ({x},{y})");
                Assert.That(resp.Probe.Ceiling!.Z, Is.EqualTo(8.0).Within(1e-4));
            } else {
                Assert.That(resp.Probe!.Ceiling, Is.Null, $"Expected clean pass through hole at ({x},{y})");
            }
        }
    }

    [Test]
    public void MappedItem_RotationScaleReflection_AndIfcProxy_ResolveAccurately() {
        // RepresentationMap holds a unit triangle in local XY at z=0: (0,0,0), (2,0,0), (0,1,0)
        // with MappingOrigin at (1,0,0) -> map-local points are (1,0,0), (3,0,0), (1,1,0).
        // Instance 1 (IFCPROXY): uniform scale 2, rotated 90 deg CCW around Z, translated to (10, 5, 3).
        //   Axis1=(0,1,0), Axis2=(-1,0,0), Axis3=(0,0,1), Scale=2, Origin=(10,5,3).
        //   (1,0,0) -> (10, 7, 3); (3,0,0) -> (10, 11, 3); (1,1,0) -> (8, 7, 3).
        // Instance 2 (IFCFURNISHINGELEMENT): non-uniform scale (-2, 3, 1) (mirror/reflection!) at Origin=(20, 0, 4).
        //   (1,0,0) -> (18, 0, 4); (3,0,0) -> (14, 0, 4); (1,1,0) -> (18, 3, 4).
        var step = StepEnvelope(FootUnit, """
            #10=IFCCARTESIANPOINTLIST3D(((0,0,0),(2,0,0),(0,1,0)));
            #11=IFCINDEXEDPOLYGONALFACE((1,2,3));
            #12=IFCPOLYGONALFACESET(#10,.F.,(#11),$);
            #13=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#12));
            #14=IFCCARTESIANPOINT((1,0,0));
            #15=IFCAXIS2PLACEMENT3D(#14,$,$);
            #16=IFCREPRESENTATIONMAP(#15,#13);

            #20=IFCDIRECTION((0,1,0));
            #21=IFCDIRECTION((-1,0,0));
            #22=IFCCARTESIANPOINT((10,5,3));
            #23=IFCDIRECTION((0,0,1));
            #24=IFCCARTESIANTRANSFORMATIONOPERATOR3D(#20,#21,#22,2.,#23);
            #25=IFCMAPPEDITEM(#16,#24);
            #26=IFCSHAPEREPRESENTATION($,'Body','MappedRepresentation',(#25));
            #27=IFCPRODUCTDEFINITIONSHAPE($,$,(#26));
            #28=IFCPROXY('GLB_MAPPED_PROXY_00001',$,'MappedProxy',$,$,$,#27,$);

            #30=IFCCARTESIANPOINT((20,0,4));
            #31=IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM($,$,#30,-2.,$,3.,1.);
            #32=IFCMAPPEDITEM(#16,#31);
            #33=IFCSHAPEREPRESENTATION($,'Body','MappedRepresentation',(#32));
            #34=IFCPRODUCTDEFINITIONSHAPE($,$,(#33));
            #35=IFCFURNISHINGELEMENT('GLB_MAPPED_MIRROR_0002',$,'MirroredEquip',$,$,$,#34,$);
            """);

        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);
        Assert.That(parsed.CoverageComplete, Is.True);
        Assert.That(parsed.GeometryExact, Is.True);
        Assert.That(parsed.Elements.Length, Is.EqualTo(2));

        var byGid = parsed.Elements.ToDictionary(e => e.GlobalId);
        var pBox = byGid["GLB_MAPPED_PROXY_00001"].LocalBox;
        Assert.That(pBox.MinX, Is.EqualTo(8.0).Within(1e-4));
        Assert.That(pBox.MaxX, Is.EqualTo(10.0).Within(1e-4));
        Assert.That(pBox.MinY, Is.EqualTo(7.0).Within(1e-4));
        Assert.That(pBox.MaxY, Is.EqualTo(11.0).Within(1e-4));
        Assert.That(pBox.MinZ, Is.EqualTo(3.0).Within(1e-4));

        var mElem = byGid["GLB_MAPPED_MIRROR_0002"];
        Assert.That(mElem.LocalBox.MinX, Is.EqualTo(14.0).Within(1e-4));
        Assert.That(mElem.LocalBox.MaxX, Is.EqualTo(18.0).Within(1e-4));
        Assert.That(mElem.LocalBox.MinY, Is.EqualTo(0.0).Within(1e-4));
        Assert.That(mElem.LocalBox.MaxY, Is.EqualTo(3.0).Within(1e-4));
        Assert.That(mElem.LocalBox.MinZ, Is.EqualTo(4.0).Within(1e-4));
        // Reflection must flip winding so triangle normal still points +Z (not inverted -Z).
        var n = Vector3.Cross(mElem.LocalVertices[1] - mElem.LocalVertices[0], mElem.LocalVertices[2] - mElem.LocalVertices[0]);
        Assert.That(n.Z, Is.GreaterThan(0.0f), "Mirrored MappedItem must flip triangle winding to preserve outward normal.");
    }

    [Test]
    public void NativeParityComparator_VerifiesExactRotatedMatch_AndDetectsHashShiftAndGeometryMismatch() {
        var step = StepEnvelope(FootUnit, PolygonalBox(20, "IFCBEAM", "GLB_PARITY_BEAM_000001", 0, 0, 0, 5, 4, 2, 7));
        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);
        var metrics = new NativeIfcCaptureMetrics(100_000, 120_000, 110_000, 12.5, 12.5, 12.5);
        // Rotated90At10_4 maps [0..4]x[0..2]x[5..7] -> [8..10]x[4..8]x[5..7].
        // Sampled host points on the rotated box faces: (8, 4, 5), (10, 8, 7), (9, 6, 7).
        var exactCapture = new NativeIfcLinkCapture(
            ProjectCode: "P00", LinkUniqueId: "lnk-1", LinkInstanceId: 500, LinkName: "test-link",
            LinkRevitVersion: "v1", ExternalFileSha256: parsed.Identity.FileSha256, ExternalFileBytes: parsed.Identity.FileByteLength,
            ToHostMatrix: Rotated90At10_4.ToMatrix().ToArray(),
            ScopeHostBox: [0, 0, 0, 20, 20, 15],
            Metrics: metrics,
            Elements: [
                new NativeIfcElementSample(101, "rvt-u1", "GLB_PARITY_BEAM_000001", "Structural Framing",
                    [8, 4, 5, 10, 8, 7], 12, [8, 4, 5, 10, 8, 7, 9, 6, 7])
            ]);

        var okReport = IfcNativeParity.Compare(parsed, exactCapture);
        Assert.That(okReport.Verdict, Is.EqualTo(IfcNativeParityVerdict.VerifiedWithinTolerance));
        Assert.That(okReport.MatchedByIfcGuid, Is.EqualTo(1));
        Assert.That(okReport.AabbErrorMaxFt, Is.EqualTo(0.0).Within(1e-5));
        Assert.That(okReport.SurfaceDistMaxFt, Is.EqualTo(0.0).Within(1e-5));

        // Wrong SHA-256 must fail closed with SourceHashMismatch!
        var wrongHash = IfcNativeParity.Compare(parsed, exactCapture with { ExternalFileSha256 = new string('0', 64) });
        Assert.That(wrongHash.Verdict, Is.EqualTo(IfcNativeParityVerdict.SourceHashMismatch));

        // Shifted native box (simulating Internal Origin vs Project Base Point offset of +10 ft in X) -> GeometryMismatch + exact centroid delta!
        var shifted = IfcNativeParity.Compare(parsed, exactCapture with {
            Elements = [
                new NativeIfcElementSample(101, "rvt-u1", "GLB_PARITY_BEAM_000001", "Structural Framing",
                    [18, 4, 5, 20, 8, 7], 12, [18, 4, 5, 20, 8, 7])
            ]
        });
        Assert.That(shifted.Verdict, Is.EqualTo(IfcNativeParityVerdict.GeometryMismatch));
        Assert.That(shifted.MedianCentroidDeltaFt![0], Is.EqualTo(-10.0).Within(1e-4));
        Assert.That(shifted.SurfaceDistMaxFt, Is.GreaterThan(9.9));
    }

    [Test]
    public void DegenerateTrianglesEarlyNormalIndexNonBodyRepsAndChunkMemo_BehaveCleanly() {
        // Early IFC4 IfcTriangulatedFaceSet with NormalIndex (nested list), plus one degenerate triangle, plus Axis rep.
        var step = StepEnvelope(FootUnit, """
            #10=IFCCARTESIANPOINTLIST3D(((0,0,5),(2,0,5),(0,2,5),(1,0,5)));
            #11=IFCTRIANGULATEDFACESET(#10,$,.F.,((1,2,3),(1,4,2)),((1,1,1),(1,1,1)));
            #12=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#11));
            #13=IFCSHAPEREPRESENTATION($,'Axis','Curve2D',(#99));
            #14=IFCPRODUCTDEFINITIONSHAPE($,$,(#12,#13));
            #15=IFCBEAM('GLB_EARLY_TFS_00000001',$,'EarlyTfs',$,$,$,#14,$);
            """);
        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);
        Assert.That(parsed.CoverageComplete, Is.True);
        Assert.That(parsed.Elements.Length, Is.EqualTo(1));
        Assert.That(parsed.Elements[0].TriangleCount, Is.EqualTo(1), "Collinear degenerate triangle must be filtered.");
        Assert.That(parsed.DegenerateTrianglesSkipped, Is.EqualTo(1));
        Assert.That(parsed.NonBodyRepresentationsSkipped, Is.EqualTo(1));

        // Ephemeral in-memory chunk memo reuses encoded PESG chunk across repeat scoped snapshots.
        var memo = new Dictionary<ObservationKey, EncodedGeometryChunk>();
        var s1 = IfcSpaceAdapter.BuildScopedSnapshot(parsed, MakeHost(), [MakeLink("link-m", 4001, Frame3.Identity)], [new Aabb(-1, -1, 0, 5, 5, 10)], chunkMemo: memo);
        var s2 = IfcSpaceAdapter.BuildScopedSnapshot(parsed, MakeHost(), [MakeLink("link-m", 4001, Frame3.Identity)], [new Aabb(-2, -2, 0, 6, 6, 10)], chunkMemo: memo);
        Assert.That(memo.Count, Is.EqualTo(1));
        Assert.That(s1.Snapshot.Chunks[0].Sha256, Is.EqualTo(s2.Snapshot.Chunks[0].Sha256));
    }

    [Test]
    public void OneScopedSnapshot_DrivesRealPsc1SceneAndNontrivialQueries_OnSameEvidence() {
        // Host duct focus element running along X=[0..20], Y=[4..6], Z=[9..10].
        // Linked IFC structural beam crossing at X=[9..11], Y=[0..10], Z=[8.5..10.5] (in METREs -> exact feet).
        var beamMinM = (9.0 * 0.3048, 0.0, 8.5 * 0.3048);
        var beamMaxM = (11.0 * 0.3048, 10.0 * 0.3048, 10.5 * 0.3048);
        var step = StepEnvelope(MeterUnit,
            PolygonalBox(20, "IFCBEAM", "GLB_CROSS_BEAM_0000001", 0, beamMinM.Item1, beamMinM.Item2, beamMinM.Item3, beamMaxM.Item1, beamMaxM.Item2, beamMaxM.Item3));
        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);

        var ductBox = new Aabb(0, 4, 9, 20, 6, 10);
        var hostDuct = new IfcHostElement(
            ElementId: 40001, UniqueId: "host-duct-sa7-1", Category: "Ducts", Kind: PrimKind.Solid,
            LocalTriangles: SolidBoxTris(ductBox), VersionGuid: "host-duct-v1");
        var focusSubject = new SubjectExclusion("host-doc", new Placement("host-doc", null), "host-duct-sa7-1");

        var scope = ductBox.Expand(5.0); // 5-foot context around focus
        var scoped = IfcSpaceAdapter.BuildScopedSnapshot(
            parsed, MakeHost([hostDuct]), [MakeLink("link-struct-sim", 9001, Frame3.Identity)], [scope]);

        // 1) Real scoped PSC1 picture (focus host duct + 5-ft IFC beam context).
        byte[]? stagedPsc1 = null;
        var sceneResp = SpaceReplay.Execute(
            new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                    Scene: new SceneReplayRequest([focusSubject], 5.0, SceneContextRepresentation.Meshes))),
            scoped.Chunks,
            cache: null,
            stageScene: write => {
                using var ms = new MemoryStream();
                write(ms);
                stagedPsc1 = ms.ToArray();
                var sha = SpaceGeometryChunkCodec.ComputeSha256Hex(stagedPsc1);
                return (new SpaceStagedFile(sha, stagedPsc1.LongLength), null);
            });

        Assert.That(sceneResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(stagedPsc1, Is.Not.Null);
        Assert.That(Encoding.ASCII.GetString(stagedPsc1!, 0, 4), Is.EqualTo("PSC1"));
        Assert.That(sceneResp.Scene!.Artifact.Scene.FocusElements, Is.EqualTo(1));
        Assert.That(sceneResp.Scene.Artifact.Scene.ContextElements, Is.EqualTo(1));
        Assert.That(sceneResp.Scene.Artifact.Scene.Triangles, Is.EqualTo(24)); // 12 host + 12 IFC beam

        // 2) Sweep along the duct path (excluding the duct itself) MUST hit the IFC beam!
        var sweepHit = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                Sweep: new SweepRequest(new Region("box", Box: [0, 0, 5, 20, 10, 12]), [[1, 5, 9.5], [19, 5, 9.5]], 2.0, 1.0, 0.0,
                    Filter: new FilterRequest(Exclusions: [focusSubject])))),
            scoped.Chunks);
        Assert.That(sweepHit.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sweepHit.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(sweepHit.Sweep.Obstructions.Any(h => h.Handle.UniqueId == "ifc:GLB_CROSS_BEAM_0000001" && h.Handle.ElementId == 0), Is.True);

        // 3) Sweep in the open aisle below the beam (z = 6.0) MUST return FullClear on the same evidence!
        var sweepClear = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                Sweep: new SweepRequest(new Region("box", Box: [0, 0, 5, 20, 10, 12]), [[1, 5, 6.0], [19, 5, 6.0]], 2.0, 1.0, 0.0,
                    Filter: new FilterRequest(Exclusions: [focusSubject])))),
            scoped.Chunks);
        Assert.That(sweepClear.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sweepClear.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));

        // 4) Horizontal slice at z = [9.2, 9.8] finds both the host duct and the IFC beam!
        var sliceResp = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Slice,
                Slice: new SliceRequest(new Region("box", Box: [0, 0, 5, 20, 10, 12]), 9.2, 9.8))),
            scoped.Chunks);
        Assert.That(sliceResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sliceResp.Slice!.Elements.Select(e => e.Handle.UniqueId),
            Is.EquivalentTo(new[] { "host-duct-sa7-1", "ifc:GLB_CROSS_BEAM_0000001" }));

        // Census on the same evidence counts both Host and IfcLink buckets.
        var censusResp = SpaceReplay.Execute(new SpaceReplayRequest(
            SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Census,
                Census: new CensusRequest([0, 0, 5, 20, 10, 12]))),
            scoped.Chunks);
        Assert.That(censusResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(censusResp.Census!.Buckets.Any(b => b.Source == SourceKind.IfcLink && b.Category == "Structural Framing"), Is.True);
    }

    [Test]
    public void RealSpaceRunnerServe_ConsumesDirectIfcScopedSnapshot_StagesPsc1_AndReusesWarmCache() {
        var runnerPath = FindSpaceRunnerDll();
        Assert.That(File.Exists(runnerPath), Is.True, $"Built Pe.Space.Runner.dll not found at {runnerPath}");

        var step = StepEnvelope(FootUnit,
            PolygonalBox(20, "IFCBEAM", "GLB_RUNNER_BEAM_000001", 0, 8, 2, 8, 12, 6, 10));
        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);
        var scoped = IfcSpaceAdapter.BuildScopedSnapshot(
            parsed, MakeHost(),
            [MakeLink("link-run-1", 8001, Frame3.Identity), MakeLink("link-run-2", 8002, Rotated90At10_4)],
            [new Aabb(-2, -2, 0, 25, 25, 15)]);

        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-ifc-runner-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        try {
            using var runner = StartSpaceRunner(runnerPath, stagingRoot);

            // 1) Scene projection through real Pe.Space.Runner --serve stages a real PSC1 file.
            var sceneReq = new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                    Scene: new SceneReplayRequest([], 0, SceneContextRepresentation.Meshes, Bounds: new Aabb(-1, -1, 0, 24, 24, 14))));
            var (sceneResp, frameBytes) = SendRunnerRequest(runner, sceneReq, scoped.Chunks);
            Assert.That(sceneResp.Status, Is.EqualTo(SpaceReplayStatus.Answered), sceneResp.Gap?.Reason);
            Assert.That(frameBytes, Is.LessThan(64 * 1024));
            Assert.That(sceneResp.Scene!.Artifact.Scene.Elements, Is.EqualTo(2));
            Assert.That(sceneResp.Scene.Artifact.Scene.Triangles, Is.EqualTo(24));
            var stagingReceipt = sceneResp.Scene.Artifact.Evidence.Staging;
            Assert.That(stagingReceipt?.Scene, Is.Not.Null);
            var stagedPsc1Path = Path.Combine(stagingRoot, stagingReceipt!.Token, "scene.psc1");
            Assert.That(File.Exists(stagedPsc1Path), Is.True);
            var psc1Bytes = File.ReadAllBytes(stagedPsc1Path);
            Assert.That(Encoding.ASCII.GetString(psc1Bytes, 0, 4), Is.EqualTo("PSC1"));

            // 2) Sweep on the exact same evidence and same warm --serve process hits the rotated placement at X=[4..8], Y=[12..16].
            var sweepReq = new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion, scoped.Snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                    Sweep: new SweepRequest(new Region("box", Box: [0, 0, 1, 20, 20, 13]), [[1, 14, 9], [15, 14, 9]], 1.0, 1.0, 0.0)));
            var (sweepResp, _) = SendRunnerRequest(runner, sweepReq, scoped.Chunks);
            Assert.That(sweepResp.Status, Is.EqualTo(SpaceReplayStatus.Answered), sweepResp.Gap?.Reason);
            Assert.That(sweepResp.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
            Assert.That(sweepResp.Sweep.Obstructions.Any(o => o.Subject.Placement.LinkUniqueId == "link-run-2" && o.Handle.UniqueId == "ifc:GLB_RUNNER_BEAM_000001"), Is.True);

            runner.StandardInput.Close();
            Assert.That(runner.WaitForExit(5000), Is.True);
            Assert.That(runner.ExitCode, Is.EqualTo(0));
        } finally {
            try { if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true); } catch { }
        }
    }

    /// <summary>Env-gated end-to-end measurement benchmark for real IFC files (reads <c>PE_IFC_BENCH_FILE</c>
    /// and writes aggregate-only JSON receipts + staged PSC1 to <c>PE_IFC_BENCH_OUT</c>). Never prints model contents.</summary>
    [Test]
    [Explicit("Runs only when invoked explicitly with PE_IFC_BENCH_FILE and PE_IFC_BENCH_OUT.")]
    public unsafe void BenchmarkPrivateIfcEndToEnd() {
        var ifcPath = Environment.GetEnvironmentVariable("PE_IFC_BENCH_FILE");
        var outDir = Environment.GetEnvironmentVariable("PE_IFC_BENCH_OUT");
        Assert.That(ifcPath, Is.Not.Null.And.Not.Empty, "Set PE_IFC_BENCH_FILE.");
        Assert.That(outDir, Is.Not.Null.And.Not.Empty, "Set PE_IFC_BENCH_OUT.");
        Assert.That(File.Exists(ifcPath), Is.True, "IFC file not found.");
        Directory.CreateDirectory(outDir!);

        var runnerPath = FindSpaceRunnerDll();
        Assert.That(File.Exists(runnerPath), Is.True, $"Build Pe.Space.Runner first: {runnerPath}");

        var proc = Process.GetCurrentProcess();
        var fileBytes = new FileInfo(ifcPath!).Length;
        var threads = Environment.ProcessorCount;

        // 1) Measure streaming SHA-256 + memory-mapped parse (first pass + warm repeat).
        var shaClock = Stopwatch.StartNew();
        string fileSha;
        using (var fs = new FileStream(ifcPath!, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20))
            fileSha = IfcFastReader.ComputeSha256Hex(fs);
        var shaMs = shaClock.Elapsed.TotalMilliseconds;

        IfcReadResult ParseMapped(out double wallMs) {
            var sw = Stopwatch.StartNew();
            using var stream = new FileStream(ifcPath!, FileMode.Open, FileAccess.Read, FileShare.Read);
            using var map = MemoryMappedFile.CreateFromFile(stream, null, 0, MemoryMappedFileAccess.Read, HandleInheritability.None, leaveOpen: true);
            using var view = map.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read);
            byte* ptr = null;
            view.SafeMemoryMappedViewHandle.AcquirePointer(ref ptr);
            try {
                var r = IfcFastReader.Parse(ptr + view.PointerOffset, stream.Length, fileSha, threads);
                wallMs = sw.Elapsed.TotalMilliseconds;
                return r;
            } finally {
                view.SafeMemoryMappedViewHandle.ReleasePointer();
            }
        }

        var managedBefore = GC.GetTotalMemory(forceFullCollection: true);
        var rssBefore = ReadSelfVmRssBytes();
        var parsedFirst = ParseMapped(out var parseFirstMs);
        var rssAfterFirst = ReadSelfVmRssBytes();
        var managedAfterFirst = GC.GetTotalMemory(forceFullCollection: true);

        // Warm repeat parse (OS page cache + JIT already hot).
        var parsedWarm = ParseMapped(out var parseWarmMs);
        var rssAfterWarm = ReadSelfVmRssBytes();
        var managedAfterWarm = GC.GetTotalMemory(forceFullCollection: true);
        // Release first parse so retained heap reflects one parsed model.
        parsedFirst = null!;
        var managedOneModel = GC.GetTotalMemory(forceFullCollection: true);

        Assert.That(parsedWarm.Elements.Length, Is.GreaterThan(0));
        var fallback = IfcSpaceAdapter.AssessFallback(parsedWarm);

        // 2) Pick dense representative scope boxes purely by element-count grid (never printing coordinates/names).
        var denseCenter = FindDensestCellCenter(parsedWarm.Elements, parsedWarm.LocalBounds);
        var scopeRoom = new Aabb(
            denseCenter.X - 17.5, denseCenter.Y - 17.5, denseCenter.Z - 7.5,
            denseCenter.X + 17.5, denseCenter.Y + 17.5, denseCenter.Z + 7.5); // 35 x 35 x 15 ft
        var scopeCorridor = new Aabb(
            denseCenter.X - 40.0, denseCenter.Y - 25.0, denseCenter.Z - 7.5,
            denseCenter.X + 40.0, denseCenter.Y + 25.0, denseCenter.Z + 7.5); // 80 x 50 x 15 ft

        var host = MakeHost();
        var primaryLink = MakeLink("sim-ifc-link-1", 10001, Frame3.Identity);
        var chunkMemo = new Dictionary<ObservationKey, EncodedGeometryChunk>();

        // Workload A: 35x35x15 ft scoped picture + queries (cold encode + warm memo encode).
        var scopedRoomCold = IfcSpaceAdapter.BuildScopedSnapshot(parsedWarm, host, [primaryLink], [scopeRoom]);
        var scopedRoomWarm = IfcSpaceAdapter.BuildScopedSnapshot(parsedWarm, host, [primaryLink], [scopeRoom], chunkMemo: chunkMemo);
        var scopedRoomRepeat = IfcSpaceAdapter.BuildScopedSnapshot(parsedWarm, host, [primaryLink], [scopeRoom], chunkMemo: chunkMemo);

        // Workload B: 80x50x15 ft larger corridor context.
        var scopedCorr = IfcSpaceAdapter.BuildScopedSnapshot(parsedWarm, host, [primaryLink], [scopeCorridor], chunkMemo: chunkMemo);

        // Workload C: Repeated + 90-deg-rotated dual placement sharing source-local chunks.
        // Place link-2 rotated 90 deg around Z centered on denseCenter so BOTH placements overlap scopeRoom!
        var rotAroundCenter = new Frame3(
            new Vec3(denseCenter.X + denseCenter.Y, denseCenter.Y - denseCenter.X, 0),
            new Vec3(0, 1, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1));
        var secondaryLink = MakeLink("sim-ifc-link-2-rot90", 10002, rotAroundCenter);
        var scopedDual = IfcSpaceAdapter.BuildScopedSnapshot(parsedWarm, host, [primaryLink, secondaryLink], [scopeRoom], chunkMemo: chunkMemo);

        // 3) Drive REAL out-of-process Pe.Space.Runner --serve --staging-root on Workloads A, B, and C.
        var stagingRoot = Path.Combine(outDir!, "staging");
        if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
        Directory.CreateDirectory(stagingRoot);

        object? runnerMetrics;
        string? roomPsc1CopyPath = null;
        string? corridorPsc1CopyPath = null;
        string? dualPsc1CopyPath = null;

        using (var runner = StartSpaceRunner(runnerPath, stagingRoot)) {
            var runnerRssStart = ReadProcessVmRssBytes(runner.Id);

            object RunWorkload(string label, IfcScopedSnapshot sc, Aabb box, string psc1OutName, out string? savedPsc1) {
                savedPsc1 = null;
                var sceneReq = new SpaceReplayRequest(
                    SpaceReplayProtocol.SchemaVersion, sc.Snapshot,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                        Scene: new SceneReplayRequest([], 0, SceneContextRepresentation.Meshes, Bounds: box)));
                var sw = Stopwatch.StartNew();
                var (scene1, sceneFrameBytes) = SendRunnerRequest(runner, sceneReq, sc.Chunks);
                var scene1WallMs = sw.Elapsed.TotalMilliseconds;
                Assert.That(scene1.Status, Is.EqualTo(SpaceReplayStatus.Answered), $"{label} scene1: {scene1.Gap?.Reason}");

                if (scene1.Scene?.Artifact.Evidence.Staging is { Scene: not null } st) {
                    var srcPsc1 = Path.Combine(stagingRoot, st.Token, "scene.psc1");
                    var dstPsc1 = Path.Combine(outDir!, psc1OutName);
                    File.Copy(srcPsc1, dstPsc1, overwrite: true);
                    savedPsc1 = dstPsc1;
                }

                sw.Restart();
                var (scene2, _) = SendRunnerRequest(runner, sceneReq, sc.Chunks);
                var scene2WallMs = sw.Elapsed.TotalMilliseconds;
                Assert.That(scene2.Status, Is.EqualTo(SpaceReplayStatus.Answered));

                // Nontrivial 20-ft duct sweep across center of scoped box.
                var cx = (box.MinX + box.MaxX) * 0.5;
                var cy = (box.MinY + box.MaxY) * 0.5;
                var cz = (box.MinZ + box.MaxZ) * 0.5;
                var halfLen = Math.Min(10.0, (box.MaxX - box.MinX) * 0.35);
                var sweepReq = new SpaceReplayRequest(
                    SpaceReplayProtocol.SchemaVersion, sc.Snapshot,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                        Sweep: new SweepRequest(new Region("box", Box: [box.MinX, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ]),
                            [[cx - halfLen, cy, cz], [cx + halfLen, cy, cz]], 2.0, 1.5, 0.167)));
                sw.Restart();
                var (sweep1, sweepFrameBytes) = SendRunnerRequest(runner, sweepReq, sc.Chunks);
                var sweep1WallMs = sw.Elapsed.TotalMilliseconds;
                Assert.That(sweep1.Status, Is.EqualTo(SpaceReplayStatus.Answered), $"{label} sweep1: {sweep1.Gap?.Reason}");

                sw.Restart();
                var (sweep2, _) = SendRunnerRequest(runner, sweepReq, sc.Chunks);
                var sweep2WallMs = sw.Elapsed.TotalMilliseconds;
                Assert.That(sweep2.Status, Is.EqualTo(SpaceReplayStatus.Answered));

                // Vertical obstruction probe at center of box (clamped inside box Z).
                var maxProbeDist = Math.Max(0.5, ((box.MaxZ - box.MinZ) * 0.5) - 0.1);
                var probeReq = new SpaceReplayRequest(
                    SpaceReplayProtocol.SchemaVersion, sc.Snapshot,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe,
                        Probe: new ProbeRequest(new Region("box", Box: [box.MinX, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ]),
                            [cx, cy, cz], MaxDistanceFt: maxProbeDist)));
                sw.Restart();
                var (probe1, _) = SendRunnerRequest(runner, probeReq, sc.Chunks);
                var probe1WallMs = sw.Elapsed.TotalMilliseconds;
                Assert.That(probe1.Status, Is.EqualTo(SpaceReplayStatus.Answered), $"{label} probe1: {probe1.Gap?.Reason}");

                // Horizontal slice band through midpoint.
                var sliceReq = new SpaceReplayRequest(
                    SpaceReplayProtocol.SchemaVersion, sc.Snapshot,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Slice,
                        Slice: new SliceRequest(new Region("box", Box: [box.MinX, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ]),
                            cz - 0.5, cz + 0.5)));
                sw.Restart();
                var (slice1, _) = SendRunnerRequest(runner, sliceReq, sc.Chunks);
                var slice1WallMs = sw.Elapsed.TotalMilliseconds;
                Assert.That(slice1.Status, Is.EqualTo(SpaceReplayStatus.Answered), $"{label} slice1: {slice1.Gap?.Reason}");

                // Census over box.
                var censusReq = new SpaceReplayRequest(
                    SpaceReplayProtocol.SchemaVersion, sc.Snapshot,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Census,
                        Census: new CensusRequest([box.MinX, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ])));
                sw.Restart();
                var (census1, _) = SendRunnerRequest(runner, censusReq, sc.Chunks);
                var census1WallMs = sw.Elapsed.TotalMilliseconds;
                Assert.That(census1.Status, Is.EqualTo(SpaceReplayStatus.Answered), $"{label} census1: {census1.Gap?.Reason}");

                var runnerRssAfter = ReadProcessVmRssBytes(runner.Id);
                return new {
                    label,
                    boxExtentFt = new[] { Math.Round(box.MaxX - box.MinX, 2), Math.Round(box.MaxY - box.MinY, 2), Math.Round(box.MaxZ - box.MinZ, 2) },
                    scopedElementPlacements = sc.ScopedElementPlacements,
                    distinctChunksEncoded = sc.DistinctChunksEncoded,
                    sharedChunkReferences = sc.SharedChunkReferences,
                    chunkBytesTotal = sc.ChunkBytesTotal,
                    encodeMs = Math.Round(sc.EncodeMs, 2),
                    sceneFrameBytes,
                    sweepFrameBytes,
                    psc1Bytes = scene1.Scene!.Artifact.Bytes,
                    psc1Elements = scene1.Scene.Artifact.Scene.Elements,
                    psc1Triangles = scene1.Scene.Artifact.Scene.Triangles,
                    psc1Completeness = scene1.Scene.Artifact.Scene.Completeness.Class.ToString(),
                    scene1WallMs = Math.Round(scene1WallMs, 2),
                    scene1ReplayMs = Math.Round(scene1.ReplayMs, 2),
                    scene2WarmWallMs = Math.Round(scene2WallMs, 2),
                    scene2WarmReplayMs = Math.Round(scene2.ReplayMs, 2),
                    sweep1WallMs = Math.Round(sweep1WallMs, 2),
                    sweep1ReplayMs = Math.Round(sweep1.ReplayMs, 2),
                    sweep1Verdict = sweep1.Sweep!.Verdict.ToString(),
                    sweep1Obstructions = sweep1.Sweep.Obstructions.Count,
                    sweep2WarmWallMs = Math.Round(sweep2WallMs, 2),
                    sweep2WarmReplayMs = Math.Round(sweep2.ReplayMs, 2),
                    probe1WallMs = Math.Round(probe1WallMs, 2),
                    probe1HasFloor = probe1.Probe!.Floor is not null,
                    probe1HasCeiling = probe1.Probe.Ceiling is not null,
                    slice1WallMs = Math.Round(slice1WallMs, 2),
                    slice1Elements = slice1.Slice!.Elements.Count,
                    slice1Pieces = slice1.Slice.Pieces,
                    census1WallMs = Math.Round(census1WallMs, 2),
                    census1Buckets = census1.Census!.Buckets.Count,
                    census1Examined = census1.Census.Searched.Examined,
                    runnerVmRssBytes = runnerRssAfter
                };
            }

            var wRoom = RunWorkload("room-35x35x15ft", scopedRoomCold, scopeRoom, "room-35x35x15.psc1", out roomPsc1CopyPath);
            var wCorr = RunWorkload("corridor-80x50x15ft", scopedCorr, scopeCorridor, "corridor-80x50x15.psc1", out corridorPsc1CopyPath);
            var wDual = RunWorkload("dual-rotated-35x35x15ft", scopedDual, scopeRoom, "dual-rotated-35x35x15.psc1", out dualPsc1CopyPath);

            runner.StandardInput.Close();
            Assert.That(runner.WaitForExit(5000), Is.True);
            Assert.That(runner.ExitCode, Is.EqualTo(0));

            runnerMetrics = new {
                runnerVmRssStartBytes = runnerRssStart,
                workloads = new[] { wRoom, wCorr, wDual }
            };
        }

        // Clean staging subfolder after copying the 3 PSC1 artifacts for web decoder proof.
        try { if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true); } catch { }

        var receipt = new {
            measuredAtUtc = DateTime.UtcNow.ToString("O"),
            os = Environment.OSVersion.VersionString,
            cpuThreads = threads,
            fileBytes,
            fileSha256 = fileSha,
            schema = parsedWarm.Identity.Schema,
            lengthUnit = parsedWarm.Identity.LengthUnit,
            feetPerUnit = parsedWarm.Identity.FeetPerUnit,
            lengthUnitResolved = parsedWarm.Identity.LengthUnitResolved,
            coverageComplete = parsedWarm.CoverageComplete,
            geometryExact = parsedWarm.GeometryExact,
            canAuthorizeNativeClearanceOrWrite = fallback.CanAuthorizeNativeClearanceOrWrite,
            elements = parsedWarm.Elements.Length,
            skippedElements = parsedWarm.SkippedElements.Length,
            triangles = parsedWarm.TriangleCount,
            records = parsedWarm.RecordCount,
            malformedRecords = parsedWarm.MalformedRecords,
            unclaimedShapes = parsedWarm.UnclaimedShapeCount,
            unsupportedGeometryTotal = parsedWarm.UnsupportedGeometryTotal,
            productsWithoutRepresentation = parsedWarm.ProductsWithoutRepresentation,
            nonPhysicalProductsSkipped = parsedWarm.NonPhysicalProductsSkipped,
            degenerateTrianglesSkipped = parsedWarm.DegenerateTrianglesSkipped,
            convexNgonsTriangulated = parsedWarm.ConvexNgonsTriangulated,
            concaveNgonsEarClipped = parsedWarm.ConcaveNgonsEarClipped,
            fallbackFanNgons = parsedWarm.FallbackFanNgons,
            facesWithVoidsOuterOnly = parsedWarm.FacesWithVoidsOuterOnly,
            localBoundsExtentFt = new[] {
                Math.Round(parsedWarm.LocalBounds.MaxX - parsedWarm.LocalBounds.MinX, 2),
                Math.Round(parsedWarm.LocalBounds.MaxY - parsedWarm.LocalBounds.MinY, 2),
                Math.Round(parsedWarm.LocalBounds.MaxZ - parsedWarm.LocalBounds.MinZ, 2),
            },
            timingsMs = new {
                sha256StreamMs = Math.Round(shaMs, 2),
                parseFirstTotalMs = Math.Round(parseFirstMs, 2),
                parseWarmTotalMs = Math.Round(parseWarmMs, 2),
                parseWarmIndexMs = Math.Round(parsedWarm.IndexSeconds * 1000.0, 2),
                parseWarmResolveMs = Math.Round(parsedWarm.ResolveSeconds * 1000.0, 2),
                parseWarmThroughputMBps = Math.Round((fileBytes / 1e6) / (parseWarmMs / 1000.0), 1),
                roomColdEncodeMs = Math.Round(scopedRoomCold.EncodeMs, 2),
                roomWarmMemoFillMs = Math.Round(scopedRoomWarm.EncodeMs, 2),
                roomWarmMemoRepeatMs = Math.Round(scopedRoomRepeat.EncodeMs, 2),
            },
            memoryBytes = new {
                hostProcessVmRssBefore = rssBefore,
                hostProcessVmRssAfterFirstParse = rssAfterFirst,
                hostProcessVmRssAfterWarmParse = rssAfterWarm,
                managedHeapBefore = managedBefore,
                managedHeapAfterFirstParse = managedAfterFirst,
                managedHeapAfterWarmParse = managedAfterWarm,
                managedHeapOneRetainedModel = managedOneModel,
            },
            runner = runnerMetrics,
            stagedPsc1Files = new[] {
                Path.GetFileName(roomPsc1CopyPath ?? ""),
                Path.GetFileName(corridorPsc1CopyPath ?? ""),
                Path.GetFileName(dualPsc1CopyPath ?? "")
            }
        };

        var json = JsonConvert.SerializeObject(receipt, Formatting.Indented);
        File.WriteAllText(Path.Combine(outDir!, "ifc-portable-receipt.json"), json);
        TestContext.Out.WriteLine(json);
    }

    private static Vec3 FindDensestCellCenter(IfcElement[] elements, Aabb bounds) {
        const double cell = 35.0;
        var counts = new Dictionary<(int, int, int), int>();
        (int X, int Y, int Z) best = default;
        var bestCount = -1;
        foreach (var e in elements) {
            var cx = (e.LocalBox.MinX + e.LocalBox.MaxX) * 0.5;
            var cy = (e.LocalBox.MinY + e.LocalBox.MaxY) * 0.5;
            var cz = (e.LocalBox.MinZ + e.LocalBox.MaxZ) * 0.5;
            var k = ((int)Math.Floor((cx - bounds.MinX) / cell), (int)Math.Floor((cy - bounds.MinY) / cell), (int)Math.Floor((cz - bounds.MinZ) / 15.0));
            var n = counts.TryGetValue(k, out var cur) ? cur + 1 : 1;
            counts[k] = n;
            if (n > bestCount) { bestCount = n; best = k; }
        }
        return new Vec3(bounds.MinX + ((best.X + 0.5) * cell), bounds.MinY + ((best.Y + 0.5) * cell), bounds.MinZ + ((best.Z + 0.5) * 15.0));
    }

    private static string FindSpaceRunnerDll() {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Pe.Tools.slnx"))) dir = dir.Parent;
        if (dir is null) throw new InvalidOperationException("Could not locate repo root.");
        return Path.Combine(dir.FullName, "dotnet", "Pe.Space.Runner", "bin", "Release", "net8.0", "Pe.Space.Runner.dll");
    }

    private static Process StartSpaceRunner(string runnerDll, string stagingRoot) {
        var psi = new ProcessStartInfo("dotnet", $"\"{runnerDll}\" --serve --staging-root \"{stagingRoot}\"") {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true
        };
        return Process.Start(psi) ?? throw new InvalidOperationException("Failed to start Pe.Space.Runner.");
    }

    private static (SpaceReplayResponse Response, long FrameBytes) SendRunnerRequest(
        Process runner,
        SpaceReplayRequest request,
        IReadOnlyDictionary<string, byte[]> chunks
    ) {
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var jsonBytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(request, settings));
        var stdin = runner.StandardInput.BaseStream;

        using (var frame = new MemoryStream()) {
            using (var w = new BinaryWriter(frame, Encoding.UTF8, leaveOpen: true)) {
                w.Write((byte)'P'); w.Write((byte)'E'); w.Write((byte)'S'); w.Write((byte)'R');
                w.Write((uint)SpaceReplayProtocol.SchemaVersion);
                w.Write((uint)jsonBytes.Length);
                w.Write(jsonBytes);
                w.Write((uint)chunks.Count);
                foreach (var kv in chunks) {
                    var shaAscii = Encoding.ASCII.GetBytes(kv.Key.ToLowerInvariant());
                    w.Write((uint)shaAscii.Length);
                    w.Write(shaAscii);
                    w.Write((uint)kv.Value.Length);
                    w.Write(kv.Value);
                }
            }
            var raw = frame.ToArray();
            stdin.Write(raw, 0, raw.Length);
            stdin.Flush();

            var stdout = runner.StandardOutput.BaseStream;
            Span<byte> hdr = stackalloc byte[12];
            ReadExact(stdout, hdr);
            if (hdr[0] != (byte)'P' || hdr[1] != (byte)'E' || hdr[2] != (byte)'S' || hdr[3] != (byte)'R')
                throw new InvalidDataException("Invalid PESR response magic from Pe.Space.Runner.");
            var respLen = BinaryPrimitives.ReadUInt32LittleEndian(hdr.Slice(8, 4));
            var respBytes = new byte[respLen];
            ReadExact(stdout, respBytes);
            Span<byte> zeroChunks = stackalloc byte[4];
            ReadExact(stdout, zeroChunks);

            var respJson = Encoding.UTF8.GetString(respBytes);
            var parsed = JsonConvert.DeserializeObject<SpaceReplayResponse>(respJson, settings)
                ?? throw new InvalidDataException("Null SpaceReplayResponse from Pe.Space.Runner.");
            return (parsed, raw.LongLength);
        }
    }

    private static void ReadExact(Stream stream, Span<byte> buffer) {
        var offset = 0;
        while (offset < buffer.Length) {
            var read = stream.Read(buffer.Slice(offset));
            if (read == 0) throw new EndOfStreamException("Unexpected EOF from Pe.Space.Runner stdout.");
            offset += read;
        }
    }

    private static long ReadSelfVmRssBytes() => ReadProcessVmRssBytes(Environment.ProcessId);

    private static long ReadProcessVmRssBytes(int pid) {
        try {
            var statusPath = $"/proc/{pid}/status";
            if (File.Exists(statusPath)) {
                foreach (var line in File.ReadLines(statusPath)) {
                    if (!line.StartsWith("VmRSS:", StringComparison.Ordinal)) continue;
                    var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length >= 2 && long.TryParse(parts[1], out var kb)) return kb * 1024L;
                }
            }
        } catch { }
        using var p = Process.GetProcessById(pid);
        p.Refresh();
        return p.WorkingSet64;
    }
}
