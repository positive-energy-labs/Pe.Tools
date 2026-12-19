using System.Numerics;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Ifc;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Portable deterministic proofs for <see cref="IfcFastReader" /> and <see cref="IfcNativeParity" />:
///     1) Known geometry across IfcPolygonalFaceSet, IfcTriangulatedFaceSet, IfcFacetedBrep,
///        IfcIndexedPolygonalFaceWithVoids, IfcShellBasedSurfaceModel, IfcFaceBasedSurfaceModel,
///        IfcMappedItem (rotation/scale/reflection), convex quads, and concave L-shaped ear-clipping.
///     2) Units (SI METRE, MILLI METRE, IFCCONVERSIONBASEDUNIT + IFCMEASUREWITHUNIT custom, unresolved unit)
///        and nested IFCLOCALPLACEMENT.
///     3) Unsupported shapes, voids, mixed products, unclaimed shapes, unresolved placements, duplicate GlobalIds,
///        and malformed records always mark CoverageComplete = false.
///     4) Exact-buffer SHA-256 hashing and CancellationToken cooperative cancellation.
///     5) Independent <see cref="IfcNativeParity" /> verification (rotated match, hash mismatch, shifted frame).
/// </summary>
[TestFixture]
public sealed class SpaceIfcReaderTests {
    private static readonly Frame3 Rotated90At10_4 = new(
        new Vec3(10, 4, 0), new Vec3(0, 1, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1));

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

    private const string MillimeterUnit = """
        #1=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
        #5=IFCUNITASSIGNMENT((#1));
        """;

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

    private static bool VerticalRayHitsAnyTriangle(IfcElement elem, double x, double y, out double hitZ) {
        hitZ = 0;
        var v = elem.LocalVertices;
        for (var i = 0; i + 2 < v.Length; i += 3) {
            var a = v[i];
            var b = v[i + 1];
            var c = v[i + 2];
            if (PointInTri2D(x, y, a.X, a.Y, b.X, b.Y, c.X, c.Y)) {
                hitZ = (a.Z + b.Z + c.Z) / 3.0;
                return true;
            }
        }
        return false;
    }

    private static bool PointInTri2D(double px, double py, double ax, double ay, double bx, double by, double cx, double cy) {
        static double Cross(double x1, double y1, double x2, double y2, double x3, double y3) =>
            ((x2 - x1) * (y3 - y1)) - ((y2 - y1) * (x3 - x1));
        var d1 = Cross(px, py, ax, ay, bx, by);
        var d2 = Cross(px, py, bx, by, cx, cy);
        var d3 = Cross(px, py, cx, cy, ax, ay);
        var hasNeg = d1 < -1e-6 || d2 < -1e-6 || d3 < -1e-6;
        var hasPos = d1 > 1e-6 || d2 > 1e-6 || d3 > 1e-6;
        return !(hasNeg && hasPos);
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

        var raw = Utf8(step);
        var parsed = IfcFastReader.Parse(raw, threads: 1);
        Assert.That(parsed.CoverageComplete, Is.True);
        Assert.That(parsed.GeometryExact, Is.True);
        Assert.That(parsed.Identity.FileSha256, Is.EqualTo(SpaceGeometryChunkCodec.ComputeSha256Hex(raw)));
        Assert.That(parsed.Elements.Length, Is.EqualTo(3));
        Assert.That(parsed.ConcaveNgonsEarClipped, Is.EqualTo(1));
        Assert.That(parsed.FallbackFanNgons, Is.EqualTo(0));

        var byGid = parsed.Elements.ToDictionary(e => e.GlobalId);
        var slab = byGid["GLB_CONCAVE_L_SLAB_001"];
        Assert.That(slab.TriangleCount, Is.EqualTo(4));
        Assert.That(byGid["GLB_TRI_PNINDEX_000002"].LocalBox, Is.EqualTo(new Aabb(10, 0, 5, 12, 2, 5)));
        Assert.That(byGid["GLB_BREP_COL_000000003"].LocalBox, Is.EqualTo(new Aabb(20, 0, 8, 22, 2, 8)));

        Assert.That(VerticalRayHitsAnyTriangle(slab, 1.0, 1.0, out var hitZ), Is.True);
        Assert.That(hitZ, Is.EqualTo(10.0).Within(1e-4));
        Assert.That(VerticalRayHitsAnyTriangle(slab, 3.0, 3.0, out _), Is.False,
            "Ear-clipped concave L-slab must leave its notch empty.");
    }

    [Test]
    public void UnitsAndNestedLocalPlacements_ConvertToExactSourceLocalFeet() {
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

        var mmBody = PolygonalBox(20, "IFCBEAM", "GLB_MM_BEAM_0000000001", 0, 0, 0, 0, 304.8, 609.6, 914.4);
        var mmParsed = IfcFastReader.Parse(Utf8(StepEnvelope(MillimeterUnit, mmBody)), threads: 1);
        Assert.That(mmParsed.Identity.LengthUnitResolved, Is.True);
        Assert.That(mmParsed.Elements[0].LocalBox.MaxX, Is.EqualTo(1.0).Within(1e-5));
        Assert.That(mmParsed.Elements[0].LocalBox.MaxY, Is.EqualTo(2.0).Within(1e-5));
        Assert.That(mmParsed.Elements[0].LocalBox.MaxZ, Is.EqualTo(3.0).Within(1e-5));
    }

    [Test]
    public void UnsupportedShapesVoidsDuplicatesAndMalformedRecords_FailClosedOnCoverageComplete() {
        // Case A: Unsupported IFCEXTRUDEDAREASOLID alongside a valid beam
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

        // Case B: Degenerate/overlapping inner void -> fails closed to outer-only approximation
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

        // Case C: Unresolved unit & duplicate GlobalId
        var parsedC = IfcFastReader.Parse(Utf8(StepEnvelope("", PolygonalBox(20, "IFCBEAM", "GLB_NO_UNIT_0000000001", 0, 0, 0, 0, 1, 1, 1))), threads: 1);
        Assert.That(parsedC.Identity.LengthUnitResolved, Is.False);
        Assert.That(parsedC.CoverageComplete, Is.False);

        var dupGid = StepEnvelope(FootUnit,
            PolygonalBox(20, "IFCBEAM", "GLB_DUP_ID_00000000001", 0, 0, 0, 0, 2, 2, 2)
            + PolygonalBox(50, "IFCBEAM", "GLB_DUP_ID_00000000001", 0, 4, 0, 0, 6, 2, 2));
        var parsedD = IfcFastReader.Parse(Utf8(dupGid), threads: 1);
        Assert.That(parsedD.DuplicateGlobalIdCount, Is.EqualTo(2));
        Assert.That(parsedD.CoverageComplete, Is.False);

        // Case D: Mixed product, unclaimed class, unresolved placement, voids, aggregated void propagation, boolean clipping, truncated record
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
            if (name == "VoidPropagatedThroughAggregates") {
                Assert.That(p.ProductsAffectedByVoids, Is.EqualTo(1));
                Assert.That(p.Elements[0].HasUnsupportedItems, Is.True);
            }
        }
    }

    [Test]
    public void FacesWithVoidsAndSurfaceModels_TriangulateHolesExactly_AndPassRayThroughHole() {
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

        var byGid = parsed.Elements.ToDictionary(e => e.GlobalId);
        Assert.That(VerticalRayHitsAnyTriangle(byGid["GLB_EXACT_HOLE_SLAB_01"], 3.0, 3.0, out _), Is.False);
        Assert.That(VerticalRayHitsAnyTriangle(byGid["GLB_EXACT_HOLE_SLAB_01"], 1.0, 1.0, out _), Is.True);
        Assert.That(VerticalRayHitsAnyTriangle(byGid["GLB_OPENSHELL_HOLE_002"], 13.0, 3.0, out _), Is.False);
        Assert.That(VerticalRayHitsAnyTriangle(byGid["GLB_OPENSHELL_HOLE_002"], 11.0, 1.0, out _), Is.True);
        Assert.That(VerticalRayHitsAnyTriangle(byGid["GLB_FACEBASED_EQ_00003"], 22.0, 2.0, out _), Is.True);
    }

    [Test]
    public void MappedItem_RotationScaleReflection_AndIfcProxy_ResolveAccurately() {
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
        var n = Vector3.Cross(mElem.LocalVertices[1] - mElem.LocalVertices[0], mElem.LocalVertices[2] - mElem.LocalVertices[0]);
        Assert.That(n.Z, Is.GreaterThan(0.0f), "Mirrored MappedItem must flip triangle winding to preserve outward normal.");
    }

    [Test]
    public void DegenerateTrianglesEarlyNormalIndexNonBodyRepsAndCancellation_BehaveCleanly() {
        var step = StepEnvelope(FootUnit, """
            #10=IFCCARTESIANPOINTLIST3D(((0,0,5),(2,0,5),(0,2,5),(1,0,5)));
            #11=IFCTRIANGULATEDFACESET(#10,$,.F.,((1,2,3),(1,4,2)),((1,1,1),(1,1,1)));
            #12=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#11));
            #13=IFCSHAPEREPRESENTATION($,'Axis','Curve2D',(#99));
            #14=IFCPRODUCTDEFINITIONSHAPE($,$,(#12,#13));
            #15=IFCBEAM('GLB_EARLY_TFS_00000001',$,'EarlyTfs',$,$,$,#14,$);
            """);
        var raw = Utf8(step);
        var parsed = IfcFastReader.Parse(raw, threads: 1);
        Assert.That(parsed.CoverageComplete, Is.True);
        Assert.That(parsed.Elements.Length, Is.EqualTo(1));
        Assert.That(parsed.Elements[0].TriangleCount, Is.EqualTo(1));
        Assert.That(parsed.DegenerateTrianglesSkipped, Is.EqualTo(1));
        Assert.That(parsed.NonBodyRepresentationsSkipped, Is.EqualTo(1));

        using var cts = new CancellationTokenSource();
        cts.Cancel();
        Assert.Throws<OperationCanceledException>(() => IfcFastReader.Parse(raw, threads: 1, cancellation: cts.Token));
    }

    [Test]
    public void NativeParityComparator_VerifiesExactRotatedMatch_AndDetectsHashShiftAndGeometryMismatch() {
        var step = StepEnvelope(FootUnit, PolygonalBox(20, "IFCBEAM", "GLB_PARITY_BEAM_000001", 0, 0, 0, 5, 4, 2, 7));
        var parsed = IfcFastReader.Parse(Utf8(step), threads: 1);
        var metrics = new NativeIfcCaptureMetrics(100_000, 120_000, 110_000, 12.5, 12.5, 12.5);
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

        var wrongHash = IfcNativeParity.Compare(parsed, exactCapture with { ExternalFileSha256 = new string('0', 64) });
        Assert.That(wrongHash.Verdict, Is.EqualTo(IfcNativeParityVerdict.SourceHashMismatch));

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

    /// <summary>Env-gated independent native parity check: reads <c>PE_IFC_PARITY_FILE</c> and
    /// <c>PE_IFC_PARITY_CAPTURE</c>, runs <c>IfcFastReader.Parse</c> + <see cref="IfcNativeParity.Compare" />,
    /// and writes the live report JSON to <c>PE_IFC_PARITY_OUT</c>.</summary>
    [Test]
    [Explicit("Runs only when invoked explicitly with PE_IFC_PARITY_FILE, PE_IFC_PARITY_CAPTURE, and PE_IFC_PARITY_OUT.")]
    public void RunIndependentNativeParityComparison() {
        var ifcPath = Environment.GetEnvironmentVariable("PE_IFC_PARITY_FILE");
        var capturePath = Environment.GetEnvironmentVariable("PE_IFC_PARITY_CAPTURE");
        var outPath = Environment.GetEnvironmentVariable("PE_IFC_PARITY_OUT");
        Assert.That(ifcPath, Is.Not.Null.And.Not.Empty, "Set PE_IFC_PARITY_FILE.");
        Assert.That(capturePath, Is.Not.Null.And.Not.Empty, "Set PE_IFC_PARITY_CAPTURE.");
        Assert.That(outPath, Is.Not.Null.And.Not.Empty, "Set PE_IFC_PARITY_OUT.");
        Assert.That(File.Exists(ifcPath), Is.True, "IFC file not found.");
        Assert.That(File.Exists(capturePath), Is.True, "Native capture JSON not found.");

        var rawBytes = File.ReadAllBytes(ifcPath!);
        var parsed = IfcFastReader.Parse(rawBytes, threads: Math.Min(6, Environment.ProcessorCount));
        var capture = JsonConvert.DeserializeObject<NativeIfcLinkCapture>(File.ReadAllText(capturePath!))
            ?? throw new InvalidDataException("Null NativeIfcLinkCapture JSON.");
        var report = IfcNativeParity.Compare(parsed, capture);

        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outPath!))!);
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        settings.Formatting = Formatting.Indented;
        var json = JsonConvert.SerializeObject(report, settings);
        File.WriteAllText(outPath!, json);
        TestContext.Out.WriteLine(json);
    }
}
