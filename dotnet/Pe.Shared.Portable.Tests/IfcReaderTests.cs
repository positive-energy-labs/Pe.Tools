using System.Diagnostics;
using System.Text;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Ifc;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class IfcReaderTests {
    private static string WriteTempIfc(string body, string units = "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);#3=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);#4=IFCUNITASSIGNMENT((#2,#3));") {
        var path = Path.Combine(Path.GetTempPath(), $"pe-ifc-{Guid.NewGuid():N}.ifc");
        File.WriteAllText(path,
            "ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\n"
            + "#1=IFCPROJECT('0000000000000000000001',$,'Test',$,$,$,$,$,#4);\n"
            + units + "\n"
            + body + "\nENDSEC;\nEND-ISO-10303-21;\n");
        return path;
    }

    private static string? FindLocalIfcCacheRoot() {
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cache", "pe-ifc-reader-20261218");
        return Directory.Exists(root) ? root : null;
    }

    [Test]
    public void ReadsUnitsPlacementsAndUnknownProductClass() {
        // Conversion-based FOOT unit (0.3048 m), nested placement with 90-deg Z rotation, unknown IFC class.
        var path = WriteTempIfc("""
            #10=IFCCARTESIANPOINT((10.,20.,30.));
            #11=IFCDIRECTION((0.,0.,1.));
            #12=IFCDIRECTION((0.,1.,0.));
            #13=IFCAXIS2PLACEMENT3D(#10,#11,#12);
            #14=IFCLOCALPLACEMENT($,#13);
            #15=IFCCARTESIANPOINT((2.,0.,0.));
            #16=IFCAXIS2PLACEMENT3D(#15,$,$);
            #17=IFCLOCALPLACEMENT(#14,#16);
            #20=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,4.,2.);
            #21=IFCDIRECTION((0.,0.,1.));
            #22=IFCEXTRUDEDAREASOLID(#20,$,#21,6.);
            #23=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#22));
            #24=IFCPRODUCTDEFINITIONSHAPE($,$,(#23));
            #25=IFCCUSTOMFUTUREWIDGET('2x3y4z5A6B7C8D9E0F1G2H',$,'Widget',$,$,#17,#24);
            """,
            units: "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);#5=IFCMEASUREWITHUNIT(IFCRATIOMEASURE(0.3048),#2);#6=IFCCONVERSIONBASEDUNIT($,.LENGTHUNIT.,'FOOT',#5);#3=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);#4=IFCUNITASSIGNMENT((#6,#3));");
        try {
            using var doc = IfcDocument.Open(path);
            Assert.That(doc.LengthToFeet, Is.EqualTo(1.0).Within(1e-12));
            Assert.That(doc.Products.Count, Is.EqualTo(1));
            Assert.That(doc.TryGetProduct("2x3y4z5A6B7C8D9E0F1G2H", out var prod), Is.True);
            Assert.That(prod.ClassName, Is.EqualTo("IFCCUSTOMFUTUREWIDGET"));

            var geom = doc.Tessellate(prod);
            Assert.That(geom.Omission, Is.EqualTo(IfcOmissionReason.None));
            Assert.That(geom.Triangles.Length, Is.EqualTo(12));
            // Parent at (10,20,30) rotated +90 deg around Z: local +X -> world +Y, local +Y -> world -X.
            // Child at local (2,0,0) -> world (10, 22, 30). Box local [-2,2]x[-1,1]x[0,6] -> world X:[9,11], Y:[20,24], Z:[30,36].
            Assert.That(geom.Bounds.MinX, Is.EqualTo(9.0).Within(1e-6));
            Assert.That(geom.Bounds.MaxX, Is.EqualTo(11.0).Within(1e-6));
            Assert.That(geom.Bounds.MinY, Is.EqualTo(20.0).Within(1e-6));
            Assert.That(geom.Bounds.MaxY, Is.EqualTo(24.0).Within(1e-6));
            Assert.That(geom.Bounds.MinZ, Is.EqualTo(30.0).Within(1e-6));
            Assert.That(geom.Bounds.MaxZ, Is.EqualTo(36.0).Within(1e-6));
        } finally {
            File.Delete(path);
        }
    }

    [Test]
    public void ReadsFaceSetsShellsBrepsVoidsHalfSpaceAndMappedReflection() {
        var path = WriteTempIfc("""
            #10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(10.,0.,0.),(10.,10.,0.),(0.,10.,0.),(2.,2.,0.),(8.,2.,0.),(8.,8.,0.),(2.,8.,0.)));
            #11=IFCINDEXEDPOLYGONALFACEWITHVOIDS((1,2,3,4),((5,6,7,8)));
            #12=IFCPOLYGONALFACESET(#10,.F.,(#11),$);
            #13=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#12));
            #14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));
            #15=IFCSLAB('slab_with_hole_0000001',$,'Slab',$,$,$,#14);

            #20=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,4.,4.);
            #21=IFCDIRECTION((0.,0.,1.));
            #22=IFCEXTRUDEDAREASOLID(#20,$,#21,10.);
            #23=IFCCARTESIANPOINT((0.,0.,6.));
            #24=IFCAXIS2PLACEMENT3D(#23,$,$);
            #25=IFCPLANE(#24);
            #26=IFCHALFSPACESOLID(#25,.F.);
            #27=IFCBOOLEANCLIPPINGRESULT(.DIFFERENCE.,#22,#26);
            #28=IFCSHAPEREPRESENTATION($,'Body','Clipping',(#27));
            #29=IFCPRODUCTDEFINITIONSHAPE($,$,(#28));
            #30=IFCCOLUMN('clipped_col_0000000001',$,'Col',$,$,$,#29);

            #40=IFCCARTESIANPOINT((0.,0.,0.));
            #41=IFCAXIS2PLACEMENT3D(#40,$,$);
            #42=IFCREPRESENTATIONMAP(#41,#28);
            #43=IFCDIRECTION((-1.,0.,0.));
            #44=IFCDIRECTION((0.,1.,0.));
            #45=IFCCARTESIANPOINT((5.,0.,0.));
            #46=IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM(#43,#44,#45,2.,$,1.,0.5);
            #47=IFCMAPPEDITEM(#42,#46);
            #48=IFCSHAPEREPRESENTATION($,'Body','MappedRepresentation',(#47));
            #49=IFCPRODUCTDEFINITIONSHAPE($,$,(#48));
            #50=IFCCOLUMN('mapped_reflected_00001',$,'Mapped',$,$,$,#49);

            #60=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.,1.);
            #61=IFCEXTRUDEDAREASOLID(#60,$,#21,2.);
            #62=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#61));
            #63=IFCPRODUCTDEFINITIONSHAPE($,$,(#62));
            #64=IFCOPENINGELEMENT('opening_void_000000001',$,'Opening',$,$,$,#63);
            #65=IFCRELVOIDSELEMENT('rel_void_0000000000001',$,$,$,#30,#64);

            #70=IFCBOOLEANRESULT(.DIFFERENCE.,#22,#61);
            #71=IFCSHAPEREPRESENTATION($,'Body','CSG',(#70));
            #72=IFCPRODUCTDEFINITIONSHAPE($,$,(#71));
            #73=IFCWALL('general_bool_wall_0001',$,'BoolWall',$,$,$,#72);
            """,
            units: "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);#5=IFCMEASUREWITHUNIT(IFCRATIOMEASURE(0.3048),#2);#6=IFCCONVERSIONBASEDUNIT($,.LENGTHUNIT.,'FOOT',#5);#3=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);#4=IFCUNITASSIGNMENT((#6,#3));");
        try {
            using var doc = IfcDocument.Open(path);
            Assert.That(doc.Products.Count, Is.EqualTo(5));

            // 1. PolygonalFaceSet with void hole: area of outer 10x10 minus 6x6 = 64 sq ft.
            Assert.That(doc.TryGetProduct("slab_with_hole_0000001", out var slab), Is.True);
            var slabGeom = doc.Tessellate(slab);
            Assert.That(slabGeom.Triangles.Length, Is.GreaterThanOrEqualTo(8));
            var area = slabGeom.Triangles.Sum(t => 0.5 * (t.B - t.A).Cross(t.C - t.A).Length);
            Assert.That(area, Is.EqualTo(64.0).Within(1e-5));

            // 2. Half-space clipped extrusion: Z clipped from [0,10] to [0,6], flagged approximate because of IfcRelVoidsElement.
            Assert.That(doc.TryGetProduct("clipped_col_0000000001", out var col), Is.True);
            var colGeom = doc.Tessellate(col);
            Assert.That(colGeom.Bounds.MinZ, Is.EqualTo(0.0).Within(1e-6));
            Assert.That(colGeom.Bounds.MaxZ, Is.EqualTo(6.0).Within(1e-6));
            Assert.That(colGeom.HasOpening, Is.True);
            Assert.That(colGeom.Approximate, Is.True);
            // Verify capped volume = 4 * 4 * 6 = 96 cu ft via signed tetrahedron sum (also proves outward normals!).
            var vol = colGeom.Triangles.Sum(t => t.A.Dot(t.B.Cross(t.C))) / 6.0;
            Assert.That(vol, Is.EqualTo(96.0).Within(1e-4));

            // 3. Mapped item with reflection + nonuniform scale (sx=2 reflected, sy=1, sz=0.5, origin x=5):
            // X: 5 + [-2,2]*(-2) = [1, 9], Y: [-2, 2], Z: [0, 3]. Winding must stay outward (+volume = 8*4*3 = 96).
            Assert.That(doc.TryGetProduct("mapped_reflected_00001", out var mapped), Is.True);
            var mapGeom = doc.Tessellate(mapped);
            Assert.That(mapGeom.Bounds.MinX, Is.EqualTo(1.0).Within(1e-6));
            Assert.That(mapGeom.Bounds.MaxX, Is.EqualTo(9.0).Within(1e-6));
            Assert.That(mapGeom.Bounds.MaxZ, Is.EqualTo(3.0).Within(1e-6));
            var mapVol = mapGeom.Triangles.Sum(t => t.A.Dot(t.B.Cross(t.C))) / 6.0;
            Assert.That(mapVol, Is.EqualTo(96.0).Within(1e-4));

            // 4. OpeningElement yields named omission, not triangles.
            Assert.That(doc.TryGetProduct("opening_void_000000001", out var opening), Is.True);
            var openGeom = doc.Tessellate(opening);
            Assert.That(openGeom.Triangles.Length, Is.EqualTo(0));
            Assert.That(openGeom.Omission, Is.EqualTo(IfcOmissionReason.OpeningElement));

            // 5. General boolean is flagged HasGeneralBoolean so Revit CaptureLocal falls through to native.
            Assert.That(doc.TryGetProduct("general_bool_wall_0001", out var boolWall), Is.True);
            var boolGeom = doc.Tessellate(boolWall);
            Assert.That(boolGeom.HasGeneralBoolean, Is.True);
            Assert.That(boolGeom.Approximate, Is.True);
            Assert.That(colGeom.HasGeneralBoolean, Is.False);

            // 6. QueryCrop hits only overlapping products.
            var cropHits = doc.QueryCrop(new Aabb(8.5, -1, 0.5, 9.5, 1, 2)).Select(x => x.Product.GlobalId).ToArray();
            Assert.That(cropHits, Is.EquivalentTo(new[] { "mapped_reflected_00001" }));

            // 7. Open handle permits rename/delete (FileShare.Delete) so designers or sync clients never get locked out.
            var movedPath = path + ".moved";
            try {
                File.Move(path, movedPath);
                Assert.That(doc.Tessellate(slab).Triangles.Length, Is.GreaterThanOrEqualTo(8));
                File.Delete(movedPath);
            } finally {
                if (File.Exists(movedPath)) File.Delete(movedPath);
            }
        } finally {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Test]
    public void ReadsArcsInCompositeCurveAndIndexedPolyCurve() {
        // Semicircle + closing line in DEGREE angle units, extruded by 1 ft.
        var path = WriteTempIfc("""
            #10=IFCCARTESIANPOINT((0.,0.));
            #11=IFCAXIS2PLACEMENT2D(#10,$);
            #12=IFCCIRCLE(#11,2.);
            #13=IFCTRIMMEDCURVE(#12,(IFCPARAMETERVALUE(0.)),(IFCPARAMETERVALUE(180.)),.T.,.PARAMETER.);
            #14=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#13);
            #15=IFCCARTESIANPOINT((-2.,0.));
            #16=IFCCARTESIANPOINT((2.,0.));
            #17=IFCPOLYLINE((#15,#16));
            #18=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#17);
            #19=IFCCOMPOSITECURVE((#14,#18),.F.);
            #20=IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,#19);
            #21=IFCDIRECTION((0.,0.,1.));
            #22=IFCEXTRUDEDAREASOLID(#20,$,#21,1.);
            #23=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#22));
            #24=IFCPRODUCTDEFINITIONSHAPE($,$,(#23));
            #25=IFCSLAB('arc_slab_0000000000001',$,'ArcSlab',$,$,$,#24);
            """,
            units: "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);#5=IFCMEASUREWITHUNIT(IFCRATIOMEASURE(0.3048),#2);#6=IFCCONVERSIONBASEDUNIT($,.LENGTHUNIT.,'FOOT',#5);#3=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);#7=IFCMEASUREWITHUNIT(IFCPLANEANGLEMEASURE(0.017453292519943295),#3);#8=IFCCONVERSIONBASEDUNIT($,.PLANEANGLEUNIT.,'DEGREE',#7);#4=IFCUNITASSIGNMENT((#6,#8));");
        try {
            using var doc = IfcDocument.Open(path);
            Assert.That(doc.TryGetProduct("arc_slab_0000000000001", out var prod), Is.True);
            var geom = doc.Tessellate(prod);
            Assert.That(geom.Bounds.MinX, Is.EqualTo(-2.0).Within(1e-4));
            Assert.That(geom.Bounds.MaxX, Is.EqualTo(2.0).Within(1e-4));
            Assert.That(geom.Bounds.MinY, Is.EqualTo(0.0).Within(1e-4));
            Assert.That(geom.Bounds.MaxY, Is.EqualTo(2.0).Within(1e-4));
            var vol = geom.Triangles.Sum(t => t.A.Dot(t.B.Cross(t.C))) / 6.0;
            Assert.That(vol, Is.EqualTo(0.5 * Math.PI * 4.0).Within(0.02));
        } finally {
            File.Delete(path);
        }
    }

    [Test]
    public void FrameCheckEnforcesToleranceMinimumMatchesAndFreshness() {
        var good = Enumerable.Range(0, 8)
            .Select(i => new IfcFrameSample($"g{i}", new Aabb(i, 0, 0, i + 1, 1, 1), new Aabb(i + 0.002, 0, 0, i + 1, 1, 1)))
            .ToArray();
        var pass = IfcFrameCheck.Evaluate(good);
        Assert.That(pass.Passed, Is.True);
        Assert.That(pass.MaxFaceDeviationFt, Is.EqualTo(0.002).Within(1e-9));

        // 0.0031 ft on one face fails without fitting.
        var bad = good.ToArray();
        bad[3] = new IfcFrameSample("g3", new Aabb(3, 0, 0, 4, 1, 1), new Aabb(3, 0, 0, 4.0031, 1, 1));
        var miss = IfcFrameCheck.Evaluate(bad);
        Assert.That(miss.Passed, Is.False);
        Assert.That(miss.FallbackReason, Is.EqualTo("frame-mismatch"));
        Assert.That(miss.WorstGlobalId, Is.EqualTo("g3"));

        // Fewer than 8 matches fails.
        var tooFew = IfcFrameCheck.Evaluate(good.Take(7).ToArray());
        Assert.That(tooFew.Passed, Is.False);
        Assert.That(tooFew.FallbackReason, Is.EqualTo("too-few-matches"));

        // IFC newer than Revit link fails.
        var t = new DateTime(2026, 12, 20, 0, 0, 0, DateTimeKind.Utc);
        var newer = IfcFrameCheck.CheckFreshness(true, t.AddSeconds(1), t);
        Assert.That(newer, Is.Not.Null);
        Assert.That(newer!.FallbackReason, Is.EqualTo("ifc-newer-than-link"));
        Assert.That(IfcFrameCheck.CheckFreshness(true, t, t), Is.Null);
    }

    [Test]
    public void ReadsIShapeFilletsAndNegativeScaleMappedTransform() {
        // I-shape W=2, D=4, tw=0.4, tf=0.5, fillet r=0.2 extruded by 10 ft, plus a scale=-1 mapped copy.
        var path = WriteTempIfc("""
            #10=IFCISHAPEPROFILEDEF(.AREA.,$,$,2.,4.,0.4,0.5,0.2);
            #11=IFCDIRECTION((0.,0.,1.));
            #12=IFCEXTRUDEDAREASOLID(#10,$,#11,10.);
            #13=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#12));
            #14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));
            #15=IFCBEAM('ishape_fillet_00000001',$,'Beam',$,$,$,#14);

            #20=IFCCARTESIANPOINT((0.,0.,0.));
            #21=IFCAXIS2PLACEMENT3D(#20,$,$);
            #22=IFCREPRESENTATIONMAP(#21,#13);
            #23=IFCCARTESIANPOINT((0.,0.,10.));
            #24=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#23,-1.,$);
            #25=IFCMAPPEDITEM(#22,#24);
            #26=IFCSHAPEREPRESENTATION($,'Body','MappedRepresentation',(#25));
            #27=IFCPRODUCTDEFINITIONSHAPE($,$,(#26));
            #28=IFCBEAM('ishape_negscale_000001',$,'BeamNeg',$,$,$,#27);
            """,
            units: "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);#5=IFCMEASUREWITHUNIT(IFCRATIOMEASURE(0.3048),#2);#6=IFCCONVERSIONBASEDUNIT($,.LENGTHUNIT.,'FOOT',#5);#3=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);#4=IFCUNITASSIGNMENT((#6,#3));");
        try {
            using var doc = IfcDocument.Open(path);
            Assert.That(doc.TryGetProduct("ishape_fillet_00000001", out var beam), Is.True);
            var g = doc.Tessellate(beam);
            Assert.That(g.Bounds.MinX, Is.EqualTo(-1.0).Within(1e-6));
            Assert.That(g.Bounds.MaxX, Is.EqualTo(1.0).Within(1e-6));
            Assert.That(g.Bounds.MinY, Is.EqualTo(-2.0).Within(1e-6));
            Assert.That(g.Bounds.MaxY, Is.EqualTo(2.0).Within(1e-6));
            // Exact I-shape cross-section area: 2*flanges(2*0.5) + web(3*0.4) + 4 fillets (r^2*(1 - pi/4)).
            var expectedArea = 2 * (2.0 * 0.5) + (3.0 * 0.4) + 4 * 0.04 * (1.0 - Math.PI * 0.25);
            var vol = g.Triangles.Sum(t => t.A.Dot(t.B.Cross(t.C))) / 6.0;
            Assert.That(vol, Is.EqualTo(expectedArea * 10.0).Within(0.05));

            Assert.That(doc.TryGetProduct("ishape_negscale_000001", out var neg), Is.True);
            var gn = doc.Tessellate(neg);
            Assert.That(gn.Bounds.MinZ, Is.EqualTo(0.0).Within(1e-6));
            Assert.That(gn.Bounds.MaxZ, Is.EqualTo(10.0).Within(1e-6));
            var volN = gn.Triangles.Sum(t => t.A.Dot(t.B.Cross(t.C))) / 6.0;
            Assert.That(volN, Is.EqualTo(expectedArea * 10.0).Within(0.05));
        } finally {
            File.Delete(path);
        }
    }

    [Test]
    public void ReadsMappedItemWithNonIdentityMappingOrigin() {
        // Boxes verified against IfcOpenShell (metres, converted to feet via 1 / 0.3048):
        // map_origin_shift_00001: [11, 2, 3]..[12, 4, 6] m
        // map_origin_rot90_00001: [-2, 0, 0]..[0, 1, 3] m
        // map_origin_target_comp: [7, -1, 3]..[8, 1, 6] m
        var path = WriteTempIfc("""
            #5=IFCCARTESIANPOINT((0.,0.,0.));
            #6=IFCAXIS2PLACEMENT3D(#5,$,$);
            #7=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,#6,$);
            #8=IFCLOCALPLACEMENT($,#6);
            #10=IFCCARTESIANPOINT((0.5,1.));
            #11=IFCAXIS2PLACEMENT2D(#10,$);
            #12=IFCRECTANGLEPROFILEDEF(.AREA.,$,#11,1.,2.);
            #13=IFCDIRECTION((0.,0.,1.));
            #14=IFCEXTRUDEDAREASOLID(#12,#6,#13,3.);
            #15=IFCSHAPEREPRESENTATION(#7,'Body','SweptSolid',(#14));

            #20=IFCCARTESIANPOINT((1.,2.,3.));
            #21=IFCAXIS2PLACEMENT3D(#20,$,$);
            #22=IFCREPRESENTATIONMAP(#21,#15);
            #23=IFCCARTESIANPOINT((10.,0.,0.));
            #24=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#23,$,$);
            #25=IFCMAPPEDITEM(#22,#24);
            #26=IFCSHAPEREPRESENTATION(#7,'Body','MappedRepresentation',(#25));
            #27=IFCPRODUCTDEFINITIONSHAPE($,$,(#26));
            #28=IFCBUILDINGELEMENTPROXY('map_origin_shift_00001',$,'Shift',$,$,#8,#27,$,$);

            #30=IFCDIRECTION((0.,1.,0.));
            #31=IFCAXIS2PLACEMENT3D(#5,#13,#30);
            #32=IFCREPRESENTATIONMAP(#31,#15);
            #33=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#5,$,$);
            #34=IFCMAPPEDITEM(#32,#33);
            #35=IFCSHAPEREPRESENTATION(#7,'Body','MappedRepresentation',(#34));
            #36=IFCPRODUCTDEFINITIONSHAPE($,$,(#35));
            #37=IFCBUILDINGELEMENTPROXY('map_origin_rot90_00001',$,'Rot90',$,$,#8,#36,$,$);

            #40=IFCAXIS2PLACEMENT3D(#20,#13,#30);
            #41=IFCREPRESENTATIONMAP(#40,#15);
            #42=IFCDIRECTION((-1.,0.,0.));
            #43=IFCCARTESIANTRANSFORMATIONOPERATOR3D(#30,#42,#23,$,#13);
            #44=IFCMAPPEDITEM(#41,#43);
            #45=IFCSHAPEREPRESENTATION(#7,'Body','MappedRepresentation',(#44));
            #46=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));
            #47=IFCBUILDINGELEMENTPROXY('map_origin_target_comp',$,'Comp',$,$,#8,#46,$,$);
            """);
        try {
            const double m = 0.3048;
            using var doc = IfcDocument.Open(path);

            void AssertBoxMetres(string gid, double minX, double minY, double minZ, double maxX, double maxY, double maxZ) {
                Assert.That(doc.TryGetProduct(gid, out var prod), Is.True, gid);
                var b = doc.Tessellate(prod).Bounds;
                Assert.That(b.MinX * m, Is.EqualTo(minX).Within(1e-5), $"{gid}.MinX");
                Assert.That(b.MinY * m, Is.EqualTo(minY).Within(1e-5), $"{gid}.MinY");
                Assert.That(b.MinZ * m, Is.EqualTo(minZ).Within(1e-5), $"{gid}.MinZ");
                Assert.That(b.MaxX * m, Is.EqualTo(maxX).Within(1e-5), $"{gid}.MaxX");
                Assert.That(b.MaxY * m, Is.EqualTo(maxY).Within(1e-5), $"{gid}.MaxY");
                Assert.That(b.MaxZ * m, Is.EqualTo(maxZ).Within(1e-5), $"{gid}.MaxZ");
            }

            AssertBoxMetres("map_origin_shift_00001", 11, 2, 3, 12, 4, 6);
            AssertBoxMetres("map_origin_rot90_00001", -2, 0, 0, 0, 1, 3);
            AssertBoxMetres("map_origin_target_comp", 7, -1, 3, 8, 1, 6);
        } finally {
            File.Delete(path);
        }
    }

    [Test]
    public void ReadsCartesianTransformOperatorWithOmittedAxes() {
        // Boxes verified against IfcOpenShell (metres, converted to feet via 1 / 0.3048):
        // op_axis1_negx_only_001: [-1, 0, 0]..[0, 2, 3] m (Axis1=(-1,0,0), Axis2=$, Axis3=$ -> mirror, not 180 deg rotation)
        // op_axis1_oblique_00001: [-0.6, 0, 0]..[1.6, 2, 3] m (Axis1=(-0.6,0.8,0), Axis2=$ -> default +Y projects to mirror)
        // op_axis1_posy_only_001: [-2, 0, 0]..[0, 1, 3] m (Axis1=(0,1,0) collinear with default +Y -> fallback Z x X)
        // op_axis3_negz_only_001: [0, 0, -3]..[1, 2, 0] m (Axis3=(0,0,-1) only -> default +X,+Y mirror Z)
        var path = WriteTempIfc("""
            #5=IFCCARTESIANPOINT((0.,0.,0.));
            #6=IFCAXIS2PLACEMENT3D(#5,$,$);
            #7=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,#6,$);
            #8=IFCLOCALPLACEMENT($,#6);
            #10=IFCCARTESIANPOINT((0.5,1.));
            #11=IFCAXIS2PLACEMENT2D(#10,$);
            #12=IFCRECTANGLEPROFILEDEF(.AREA.,$,#11,1.,2.);
            #13=IFCDIRECTION((0.,0.,1.));
            #14=IFCEXTRUDEDAREASOLID(#12,#6,#13,3.);
            #15=IFCSHAPEREPRESENTATION(#7,'Body','SweptSolid',(#14));
            #16=IFCREPRESENTATIONMAP(#6,#15);

            #20=IFCDIRECTION((-1.,0.,0.));
            #21=IFCCARTESIANTRANSFORMATIONOPERATOR3D(#20,$,#5,$,$);
            #22=IFCMAPPEDITEM(#16,#21);
            #23=IFCSHAPEREPRESENTATION(#7,'Body','MappedRepresentation',(#22));
            #24=IFCPRODUCTDEFINITIONSHAPE($,$,(#23));
            #25=IFCBUILDINGELEMENTPROXY('op_axis1_negx_only_001',$,'A1NegX',$,$,#8,#24,$,$);

            #30=IFCDIRECTION((-0.6,0.8,0.));
            #31=IFCCARTESIANTRANSFORMATIONOPERATOR3D(#30,$,#5,$,$);
            #32=IFCMAPPEDITEM(#16,#31);
            #33=IFCSHAPEREPRESENTATION(#7,'Body','MappedRepresentation',(#32));
            #34=IFCPRODUCTDEFINITIONSHAPE($,$,(#33));
            #35=IFCBUILDINGELEMENTPROXY('op_axis1_oblique_00001',$,'A1Oblique',$,$,#8,#34,$,$);

            #40=IFCDIRECTION((0.,1.,0.));
            #41=IFCCARTESIANTRANSFORMATIONOPERATOR3D(#40,$,#5,$,$);
            #42=IFCMAPPEDITEM(#16,#41);
            #43=IFCSHAPEREPRESENTATION(#7,'Body','MappedRepresentation',(#42));
            #44=IFCPRODUCTDEFINITIONSHAPE($,$,(#43));
            #45=IFCBUILDINGELEMENTPROXY('op_axis1_posy_only_001',$,'A1PosY',$,$,#8,#44,$,$);

            #50=IFCDIRECTION((0.,0.,-1.));
            #51=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#5,$,#50);
            #52=IFCMAPPEDITEM(#16,#51);
            #53=IFCSHAPEREPRESENTATION(#7,'Body','MappedRepresentation',(#52));
            #54=IFCPRODUCTDEFINITIONSHAPE($,$,(#53));
            #55=IFCBUILDINGELEMENTPROXY('op_axis3_negz_only_001',$,'A3NegZ',$,$,#8,#54,$,$);
            """);
        try {
            const double m = 0.3048;
            using var doc = IfcDocument.Open(path);

            void AssertBoxMetres(string gid, double minX, double minY, double minZ, double maxX, double maxY, double maxZ) {
                Assert.That(doc.TryGetProduct(gid, out var prod), Is.True, gid);
                var g = doc.Tessellate(prod);
                var b = g.Bounds;
                Assert.That(b.MinX * m, Is.EqualTo(minX).Within(1e-5), $"{gid}.MinX");
                Assert.That(b.MinY * m, Is.EqualTo(minY).Within(1e-5), $"{gid}.MinY");
                Assert.That(b.MinZ * m, Is.EqualTo(minZ).Within(1e-5), $"{gid}.MinZ");
                Assert.That(b.MaxX * m, Is.EqualTo(maxX).Within(1e-5), $"{gid}.MaxX");
                Assert.That(b.MaxY * m, Is.EqualTo(maxY).Within(1e-5), $"{gid}.MaxY");
                Assert.That(b.MaxZ * m, Is.EqualTo(maxZ).Within(1e-5), $"{gid}.MaxZ");
                // Winding must stay outward (+6 m^3) even under reflection.
                var volM3 = g.Triangles.Sum(t => t.A.Dot(t.B.Cross(t.C))) / 6.0 * (m * m * m);
                Assert.That(volM3, Is.EqualTo(6.0).Within(1e-4), $"{gid}.Vol");
            }

            AssertBoxMetres("op_axis1_negx_only_001", -1, 0, 0, 0, 2, 3);
            AssertBoxMetres("op_axis1_oblique_00001", -0.6, 0, 0, 1.6, 2, 3);
            AssertBoxMetres("op_axis1_posy_only_001", -2, 0, 0, 0, 1, 3);
            AssertBoxMetres("op_axis3_negz_only_001", 0, 0, -3, 1, 2, 0);
        } finally {
            File.Delete(path);
        }
    }

    [Test]
    public void IfcApproximateMeshSurvivesSceneProjectionBlocksClearanceAndComposesWithNative() {
        // End-to-end portable proof for RULES I1 lines 7-8 & OWNER-QUEUE question semantics:
        // 1) IFC triangles stored as Approximate + RepresentationKind.IfcMesh project as real SceneRepresentation.Mesh
        //    triangles while preserving Approximate completeness/coverage.
        // 2) Replayed Clearance over that IFC-served picture capture reports Gap(Omitted), never Clear.
        // 3) Composing Overview -> IFC (IfcMesh) -> Native (NativeMesh) upgrades cleanly with zero key/digest conflict,
        //    and Clearance answers cleanly once native geometry lands.
        var path = WriteTempIfc("""
            #10=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,4.,2.);
            #11=IFCDIRECTION((0.,0.,1.));
            #12=IFCEXTRUDEDAREASOLID(#10,$,#11,6.);
            #13=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#12));
            #14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));
            #15=IFCWALL('ifc_wall_uid_000000001',$,'Wall',$,$,$,#14);
            """,
            units: "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);#5=IFCMEASUREWITHUNIT(IFCRATIOMEASURE(0.3048),#2);#6=IFCCONVERSIONBASEDUNIT($,.LENGTHUNIT.,'FOOT',#5);#3=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);#4=IFCUNITASSIGNMENT((#6,#3));");
        try {
            using var doc = IfcDocument.Open(path);
            Assert.That(doc.TryGetProduct("ifc_wall_uid_000000001", out var wallProd), Is.True);
            var ifcGeom = doc.Tessellate(wallProd);
            Assert.That(ifcGeom.Triangles.Length, Is.EqualTo(12));

            var hostPlacement = new Placement("host-doc", null);
            var linkPlacement = new Placement("host-doc", "link-inst-1");
            var fence = new DocumentOpenFence("inc-ifc", "open-ifc", 0);
            var t0 = new DateTime(2026, 12, 20, 6, 0, 0, DateTimeKind.Utc);
            double[] identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
            // Place link shifted by +10 ft in X so placement transform is also exercised.
            double[] shiftX10 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1];
            var basis = new EvidenceBasis("host-doc", fence, 1, [
                new(hostPlacement, "host-doc", new(RevisionKind.Observed, 1, "v1", null, fence, new("host-doc", "host-doc:local", fence, 1)), identity, SceneSourceState.Loaded, "Host"),
                new(linkPlacement, "link-ifc-doc", new(RevisionKind.Observed, 1, "v1", null, fence, new("link-ifc-doc", "link-ifc-doc:local", fence, 1)), shiftX10, SceneSourceState.Loaded, "IfcLink")
            ]);
            var reach = new Aabb(-20, -20, -5, 30, 20, 15);
            var rules = new SpaceCaptureRules([SourceKind.Host, SourceKind.IfcLink], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: true);
            var hostBox = new Aabb(8, -1, 0, 12, 1, 6);
            const string uid = "revit-link-el-1";

            // Encode IFC chunk under RepresentationKind.IfcMesh.
            var ifcKey = new ObservationKey("link-ifc-doc", uid, "v1", RepresentationKind.IfcMesh);
            var ifcRow = new PrimRow(0, 101, uid, "Walls", PrimKind.Mesh, ifcGeom.Bounds, ifcGeom.Triangles.Length);
            var ifcChunk = SpaceGeometryChunkCodec.Encode(ifcKey, "Walls", [ifcRow], ifcGeom.Triangles);

            // Encode slightly distinct native chunk under RepresentationKind.NativeMesh (proves distinct keys never conflict).
            var nativeKey = new ObservationKey("link-ifc-doc", uid, "v1", RepresentationKind.NativeMesh);
            var nativeTris = ifcGeom.Triangles.Select(t => new Triangle3(t.A, t.B, new Vec3(t.C.X, t.C.Y, t.C.Z + 0.0001))).ToArray();
            var nativeRow = new PrimRow(0, 101, uid, "Walls", PrimKind.Mesh, ifcGeom.Bounds.Expand(0.0001), nativeTris.Length);
            var nativeChunk = SpaceGeometryChunkCodec.Encode(nativeKey, "Walls", [nativeRow], nativeTris);
            Assert.That(nativeChunk.Ref.Sha256, Is.Not.EqualTo(ifcChunk.Ref.Sha256));

            var chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) {
                [ifcChunk.Ref.Sha256] = ifcChunk.Bytes,
                [nativeChunk.Ref.Sha256] = nativeChunk.Bytes
            };

            var overviewSnap = new SpaceObservationSnapshot(
                SpaceReplayProtocol.SchemaVersion, "obs-overview", t0, SpaceReplayProtocol.DefaultRuleVersion,
                SpatialEvidence.HostInternalFt, basis,
                [new SpaceSearch([reach], SpaceDetail.Outline, rules with { AcquisitionRequested = false }, [new Omission(linkPlacement, uid, CoverageReason.Approximate, hostBox)])],
                [new CoverageGap(linkPlacement, uid, CoverageReason.Approximate, 1, hostBox)],
                [new PlacedSourceSnapshot(0, SourceKind.Host, hostPlacement, "host-doc", []),
                 new PlacedSourceSnapshot(1, SourceKind.IfcLink, linkPlacement, "link-ifc-doc", [
                     new PlacedElementRef(101, uid, null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported, hostBox, "Walls")
                 ])],
                []);

            var ifcSnap = new SpaceObservationSnapshot(
                SpaceReplayProtocol.SchemaVersion, "obs-ifc-pic", t0, SpaceReplayProtocol.DefaultRuleVersion,
                SpatialEvidence.HostInternalFt, basis,
                [new SpaceSearch([reach], SpaceDetail.Mesh, rules, [new Omission(linkPlacement, uid, CoverageReason.Approximate, hostBox)])],
                [new CoverageGap(linkPlacement, uid, CoverageReason.Approximate, 1, hostBox)],
                [new PlacedSourceSnapshot(0, SourceKind.Host, hostPlacement, "host-doc", []),
                 new PlacedSourceSnapshot(1, SourceKind.IfcLink, linkPlacement, "link-ifc-doc", [
                     new PlacedElementRef(101, uid, ifcChunk.Ref.Sha256, AcquisitionOutcome.Approximate, AcquisitionReason.None, hostBox, "Walls")
                 ])],
                [ifcChunk.Ref]);

            var nativeSnap = new SpaceObservationSnapshot(
                SpaceReplayProtocol.SchemaVersion, "obs-native", t0, SpaceReplayProtocol.DefaultRuleVersion,
                SpatialEvidence.HostInternalFt, basis,
                [new SpaceSearch([reach], SpaceDetail.Mesh, rules, [])],
                [],
                [new PlacedSourceSnapshot(0, SourceKind.Host, hostPlacement, "host-doc", []),
                 new PlacedSourceSnapshot(1, SourceKind.IfcLink, linkPlacement, "link-ifc-doc", [
                     new PlacedElementRef(101, uid, nativeChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, hostBox, "Walls")
                 ])],
                [nativeChunk.Ref]);

            // (1) Projecting the IFC picture capture emits real Mesh triangles AND preserves Approximate coverage.
            Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(ifcChunk.Bytes, ifcChunk.Ref, out var decodedIfc, out _), Is.True);
            var decoded = new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase) {
                [ifcChunk.Ref.Sha256] = decodedIfc!
            };
            var sceneAsk = new SceneReplayRequest([], 0, SceneContextRepresentation.Meshes, Bounds: reach);
            var cov = SpaceCoverage.Cover(basis, ifcSnap.Searches.SelectMany(s => s.SearchedBoxes()).ToList(),
                new CoverageAsk(basis, reach, SpaceDetail.Mesh, rules, AllowDisclosedOmissions: true));
            using var verts = new MemoryStream();
            var projected = SceneProjector.Project(ifcSnap, decoded, sceneAsk, cov.Covered!, verts);
            var meta = projected.Metadata;
            Assert.That(meta.Triangles, Is.EqualTo(12), "IFC Approximate chunk triangles must survive scene projection.");
            Assert.That(meta.Elements.Single().Representation, Is.EqualTo(SceneRepresentation.Mesh));
            Assert.That(meta.Elements.Single().Bounds.MinX, Is.EqualTo(8.0).Within(1e-4));
            Assert.That(meta.Elements.Single().Bounds.MaxX, Is.EqualTo(12.0).Within(1e-4));
            Assert.That(meta.Evidence.Coverage.Any(g => g.Reason == CoverageReason.Approximate && g.SubjectUniqueId == uid), Is.True,
                "Scene projection must preserve Approximate coverage on IFC-served elements.");
            Assert.That(meta.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Approximate));

            // (2) Replayed Clearance overlapping the IFC-served wall MUST report Gap(Omitted), NEVER clear.
            var clearanceOverWall = new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
                Clearance: new SweepClearanceRequest([[6, 0, 3], [14, 0, 3]], WidthFt: 1, HeightFt: 1, ClearanceFt: 0.25));
            var ifcClearance = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, ifcSnap, clearanceOverWall), chunks);
            Assert.That(ifcClearance.Status, Is.EqualTo(SpaceReplayStatus.Gap),
                "A replayed clearance overlapping an IFC-served Approximate element must never report answered/clear.");
            Assert.That(ifcClearance.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

            // (3) Overview + IFC composes cleanly: IFC chunk upgrades chunk-less Overview while staying Approximate.
            var compOvIfc = SpaceReplay.Compose([overviewSnap, ifcSnap]);
            Assert.That(compOvIfc.Gap, Is.Null);
            var ovIfcEl = compOvIfc.Snapshot!.Sources[1].Elements.Single();
            Assert.That(ovIfcEl.Outcome, Is.EqualTo(AcquisitionOutcome.Approximate));
            Assert.That(ovIfcEl.ChunkSha256, Is.EqualTo(ifcChunk.Ref.Sha256));

            // (4) IFC + Native composes with zero key/digest conflict, upgrades to Acquired, and clears Approximate gap.
            var compIfcNative = SpaceReplay.Compose([ifcSnap, nativeSnap]);
            Assert.That(compIfcNative.Gap, Is.Null, "Distinct IfcMesh and NativeMesh keys must compose with zero conflict.");
            var upgradedEl = compIfcNative.Snapshot!.Sources[1].Elements.Single();
            Assert.That(upgradedEl.Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));
            Assert.That(upgradedEl.ChunkSha256, Is.EqualTo(nativeChunk.Ref.Sha256));
            Assert.That(compIfcNative.Snapshot.Coverage.Any(g => g.Reason == CoverageReason.Approximate), Is.False);
            var nativeClearance = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, compIfcNative.Snapshot, clearanceOverWall), chunks);
            Assert.That(nativeClearance.Status, Is.EqualTo(SpaceReplayStatus.Answered));
            Assert.That(nativeClearance.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked), "Native wall geometry must report the real collision.");
        } finally {
            File.Delete(path);
        }
    }

    [Test]
    [Category("LocalIfcPortfolio")]
    public void PortfolioCompleteness_EveryProductYieldsTrianglesOrNamedOmission() {
        var root = FindLocalIfcCacheRoot();
        if (root is null) Assert.Ignore("Local IFC portfolio cache is absent on this machine.");

        var files = new List<string>();
        var chadds = Path.Combine(root, "chadds.ifc");
        if (File.Exists(chadds)) files.Add(chadds);
        var portfolioDir = Path.Combine(root, "portfolio");
        if (Directory.Exists(portfolioDir))
            files.AddRange(Directory.GetFiles(portfolioDir, "*.ifc").OrderBy(f => new FileInfo(f).Length));
        if (files.Count == 0) Assert.Ignore("No IFC files found in local cache.");

        var log = new StringBuilder();
        log.AppendLine("file\tsizeMB\tentities\tproducts\twithTris\tomissions\tapprox\topenings\tgenBools\ttris\topenMs\ttessMs\trssMB\tomissionBreakdown");

        long peakRssAll = 0;
        var proc = Process.GetCurrentProcess();

        foreach (var path in files) {
            var sizeMb = new FileInfo(path).Length / (1024.0 * 1024.0);
            var swOpen = Stopwatch.StartNew();
            using var doc = IfcDocument.Open(path);
            swOpen.Stop();

            var withTris = 0;
            var approxCount = 0;
            var openingCount = 0;
            var genBoolCount = 0;
            long totalTris = 0;
            var omissions = new Dictionary<string, int>(StringComparer.Ordinal);

            var swTess = Stopwatch.StartNew();
            foreach (var prod in doc.Products) {
                var res = doc.Tessellate(prod);
                if (res.Triangles.Length > 0) {
                    withTris++;
                    totalTris += res.Triangles.Length;
                    if (res.Approximate) approxCount++;
                    if (res.HasOpening) openingCount++;
                    if (res.HasGeneralBoolean) genBoolCount++;
                } else {
                    Assert.That(res.Omission, Is.Not.EqualTo(IfcOmissionReason.None),
                        $"Product {prod.ClassName} #{prod.EntityId} yielded 0 triangles with Omission=None in {Path.GetFileName(path)}");
                    var key = res.UnsupportedClass is not null ? $"{res.Omission}:{res.UnsupportedClass}" : res.Omission.ToString();
                    omissions[key] = omissions.GetValueOrDefault(key) + 1;
                }
            }
            swTess.Stop();

            var omissionTotal = omissions.Values.Sum();
            Assert.That(withTris + omissionTotal, Is.EqualTo(doc.Products.Count),
                $"Product accounting mismatch in {Path.GetFileName(path)}");

            proc.Refresh();
            var rssMb = proc.WorkingSet64 / (1024.0 * 1024.0);
            if (proc.WorkingSet64 > peakRssAll) peakRssAll = proc.WorkingSet64;

            var breakdown = string.Join(", ", omissions.OrderByDescending(kv => kv.Value).Select(kv => $"{kv.Key}={kv.Value}"));
            var line = $"{Path.GetFileName(path)}\t{sizeMb:F1}\t{doc.EntityCount}\t{doc.Products.Count}\t{withTris}\t{omissionTotal}\t{approxCount}\t{openingCount}\t{genBoolCount}\t{totalTris}\t{swOpen.ElapsedMilliseconds}\t{swTess.ElapsedMilliseconds}\t{rssMb:F0}\t{breakdown}";
            log.AppendLine(line);
            TestContext.Progress.WriteLine(line);

            GC.Collect(2, GCCollectionMode.Forced, blocking: true, compacting: true);
        }

        var repoRoot = PrivateFixtures.RepoRoot();
        var logDir = Path.Combine(repoRoot, ".artifacts");
        Directory.CreateDirectory(logDir);
        File.WriteAllText(Path.Combine(logDir, "ifc-reader-falsifier1.tsv"), log.ToString());
        TestContext.Progress.WriteLine($"Peak working set across all {files.Count} files: {peakRssAll / (1024.0 * 1024.0):F0} MiB");
    }

    [Test]
    [Explicit("Dev-only oracle sample exporter for .artifacts/verify_ifc_oracle.py")]
    public void ExportOracleSamplesForLocalVerification() {
        var root = FindLocalIfcCacheRoot();
        if (root is null) Assert.Ignore("Local IFC portfolio cache is absent on this machine.");

        var selectedFiles = new List<string>();
        var chadds = Path.Combine(root, "chadds.ifc");
        if (File.Exists(chadds)) selectedFiles.Add(chadds);
        var portfolioDir = Path.Combine(root, "portfolio");
        if (Directory.Exists(portfolioDir)) {
            // Pick diverse small/medium firm files (< 60 MB) so oracle comparison covers every representation kind quickly.
            selectedFiles.AddRange(Directory.GetFiles(portfolioDir, "*.ifc")
                .Where(f => new FileInfo(f).Length is > 5_000_000 and < 60_000_000)
                .OrderBy(f => new FileInfo(f).Length)
                .Take(8));
        }

        var samples = new List<object>();
        var seenKey = new HashSet<string>(StringComparer.Ordinal);
        void AddSample(string path, IfcProductInfo prod, IfcTessellation res, string kind) {
            if (res.Triangles.Length is 0 or > 4000) return;
            if (!seenKey.Add($"{path}|{prod.GlobalId}")) return;
            var flat = new double[res.Triangles.Length * 9];
            for (var t = 0; t < res.Triangles.Length; t++) {
                var tri = res.Triangles[t];
                var o = t * 9;
                flat[o] = tri.A.X; flat[o + 1] = tri.A.Y; flat[o + 2] = tri.A.Z;
                flat[o + 3] = tri.B.X; flat[o + 4] = tri.B.Y; flat[o + 5] = tri.B.Z;
                flat[o + 6] = tri.C.X; flat[o + 7] = tri.C.Y; flat[o + 8] = tri.C.Z;
            }
            samples.Add(new {
                filePath = path,
                globalId = prod.GlobalId,
                className = prod.ClassName,
                kind,
                hasOpening = res.HasOpening,
                hasGeneralBoolean = res.HasGeneralBoolean,
                triangles = flat
            });
        }

        // Targeted rare representation kinds from local census (.artifacts/rare-oracle-targets.json) if present.
        var rarePath = Path.Combine(PrivateFixtures.RepoRoot(), ".artifacts", "rare-oracle-targets.json");
        var rareByFile = new Dictionary<string, List<(string GlobalId, string Target)>>(StringComparer.Ordinal);
        if (File.Exists(rarePath)) {
            var arr = Newtonsoft.Json.Linq.JArray.Parse(File.ReadAllText(rarePath));
            foreach (var item in arr) {
                var fp = item["filePath"]?.ToString();
                var gid = item["globalId"]?.ToString();
                var tgt = item["target"]?.ToString() ?? "Rare";
                if (fp is null || gid is null || !File.Exists(fp)) continue;
                if (!rareByFile.TryGetValue(fp, out var list)) rareByFile[fp] = list = [];
                list.Add((gid, tgt));
                if (!selectedFiles.Contains(fp)) selectedFiles.Add(fp);
            }
        }

        foreach (var path in selectedFiles) {
            using var doc = IfcDocument.Open(path);
            if (rareByFile.TryGetValue(path, out var targets))
                foreach (var (gid, tgt) in targets)
                    if (doc.TryGetProduct(gid, out var rp)) AddSample(path, rp, doc.Tessellate(rp), tgt);

            // Sample up to 4 products per distinct (className, hasOpening, hasGeneralBoolean, isFaceted) bucket per file.
            var buckets = new Dictionary<string, int>(StringComparer.Ordinal);
            var step = Math.Max(1, doc.Products.Count / 250);
            for (var i = 0; i < doc.Products.Count; i += step) {
                var prod = doc.Products[i];
                var res = doc.Tessellate(prod);
                if (res.Triangles.Length is 0 or > 4000) continue;
                var kind = res.HasGeneralBoolean ? "GeneralBoolean"
                    : doc.IsExactlyFaceted(prod) ? "Faceted"
                    : "ParametricOrClipped";
                var bucketKey = $"{kind}:{prod.ClassName}:{(res.HasOpening ? "open" : "solid")}";
                var seen = buckets.GetValueOrDefault(bucketKey);
                if (seen >= 4) continue;
                buckets[bucketKey] = seen + 1;
                AddSample(path, prod, res, kind);
            }
        }

        var outPath = Path.Combine(PrivateFixtures.RepoRoot(), ".artifacts", "ifc-oracle-samples.json");
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);
        File.WriteAllText(outPath, Newtonsoft.Json.JsonConvert.SerializeObject(new { samples }));
        TestContext.Progress.WriteLine($"Exported {samples.Count} sampled products across {selectedFiles.Count} files to {outPath}");
    }
}
