using System.Diagnostics;
using System.Text;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Ifc;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class IfcReaderTests {
    private string _tempDir = null!;

    [SetUp]
    public void SetUp() {
        this._tempDir = Path.Combine(Path.GetTempPath(), "pe-ifc-tests-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(this._tempDir);
    }

    [TearDown]
    public void TearDown() {
        try { if (Directory.Exists(this._tempDir)) Directory.Delete(this._tempDir, recursive: true); } catch { }
    }

    private string WriteIfc(string name, string body, string units = "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n#3=IFCUNITASSIGNMENT((#2));") {
        var path = Path.Combine(this._tempDir, name + ".ifc");
        var text = $"ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\n#1=IFCPROJECT('0000000000000000000001',$,'P',$,$,$,$,$,#3);\n{units}\n{body}\nENDSEC;\nEND-ISO-10303-21;\n";
        File.WriteAllText(path, text, Encoding.ASCII);
        return path;
    }

    [Test]
    public void PolygonalFaceSet_ClosedBoxWithClosedFalse_Voids_And_PnIndex_TessellateAsSolid() {
        // 1 m cube with Closed=.F., plus a quad with a square hole, using PnIndex indirection (unit=FOOT for exact coords).
        var path = this.WriteIfc("pfs", """
            #10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(2.,0.,0.),(2.,2.,0.),(0.,2.,0.),(0.,0.,2.),(2.,0.,2.),(2.,2.,2.),(0.,2.,2.)));
            #11=IFCINDEXEDPOLYGONALFACE((1,4,3,2));
            #12=IFCINDEXEDPOLYGONALFACE((5,6,7,8));
            #13=IFCINDEXEDPOLYGONALFACE((1,2,6,5));
            #14=IFCINDEXEDPOLYGONALFACE((2,3,7,6));
            #15=IFCINDEXEDPOLYGONALFACE((3,4,8,7));
            #16=IFCINDEXEDPOLYGONALFACE((4,1,5,8));
            #20=IFCPOLYGONALFACESET(#10,.F.,(#11,#12,#13,#14,#15,#16),$);
            #21=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#20));
            #22=IFCPRODUCTDEFINITIONSHAPE($,$,(#21));
            #23=IFCLOCALPLACEMENT($,#24);
            #24=IFCAXIS2PLACEMENT3D(#25,$,$);
            #25=IFCCARTESIANPOINT((10.,20.,30.));
            #26=IFCBUILDINGELEMENTPROXY('guid-box-closed-f',$,'Box',$,$,#23,#22,$);

            #30=IFCCARTESIANPOINTLIST3D(((99.,99.,99.),(0.,0.,0.),(4.,0.,0.),(4.,4.,0.),(0.,4.,0.),(1.,1.,0.),(3.,1.,0.),(3.,3.,0.),(1.,3.,0.)));
            #31=IFCINDEXEDPOLYGONALFACEWITHVOIDS((1,2,3,4),((5,6,7,8)));
            #32=IFCPOLYGONALFACESET(#30,.F.,(#31),(2,3,4,5,6,7,8,9));
            #33=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#32));
            #34=IFCPRODUCTDEFINITIONSHAPE($,$,(#33));
            #35=IFCBUILDINGELEMENTPROXY('guid-hole-pn',$,'Hole',$,$,$,#34,$);
            """,
            "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n#4=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#2);\n#5=IFCCONVERSIONBASEDUNIT(#6,.LENGTHUNIT.,'FOOT',#4);\n#6=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);\n#3=IFCUNITASSIGNMENT((#5));");

        using var doc = IfcDocument.Open(path);
        Assert.That(doc.LengthToFeet, Is.EqualTo(1.0).Within(1e-12));

        Assert.That(doc.TryGetProduct("guid-box-closed-f", out var boxProd), Is.True);
        Assert.That(doc.IsExactlyFaceted(boxProd), Is.True);
        var box = doc.Tessellate(boxProd);
        Assert.That(box.Omission, Is.EqualTo(IfcOmissionReason.None));
        Assert.That(box.IsSolid, Is.True, "Closed cube must classify as Solid even when IFC Closed=.F.");
        Assert.That(box.Triangles.Length, Is.EqualTo(12));
        Assert.That(box.Bounds.MinX, Is.EqualTo(10.0).Within(1e-9));
        Assert.That(box.Bounds.MaxZ, Is.EqualTo(32.0).Within(1e-9));

        Assert.That(doc.TryGetProduct("guid-hole-pn", out var holeProd), Is.True);
        var hole = doc.Tessellate(holeProd);
        Assert.That(hole.Omission, Is.EqualTo(IfcOmissionReason.None));
        Assert.That(hole.IsSolid, Is.False, "Open planar face with hole must stay Mesh");
        var area = hole.Triangles.Sum(t => (t.B - t.A).Cross(t.C - t.A).Length * 0.5);
        Assert.That(area, Is.EqualTo(16.0 - 4.0).Within(1e-6));
    }

    [Test]
    public void MultiHoleFace_ConservesExactArea_AndCrossingHoleFallsBackToNative() {
        // 10x10 face with 3 holes (1x1 each -> net area 97), plus a malformed face whose hole crosses the outer boundary.
        var path = this.WriteIfc("multihole", """
            #10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(10.,0.,0.),(10.,10.,0.),(0.,10.,0.),
              (1.,1.,0.),(2.,1.,0.),(2.,2.,0.),(1.,2.,0.),
              (4.,1.,0.),(5.,1.,0.),(5.,2.,0.),(4.,2.,0.),
              (7.,1.,0.),(8.,1.,0.),(8.,2.,0.),(7.,2.,0.),
              (8.,8.,0.),(12.,8.,0.),(12.,12.,0.),(8.,12.,0.)));
            #11=IFCINDEXEDPOLYGONALFACEWITHVOIDS((1,2,3,4),((5,6,7,8),(9,10,11,12),(13,14,15,16)));
            #12=IFCPOLYGONALFACESET(#10,.F.,(#11),$);
            #13=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#12));
            #14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));
            #15=IFCBUILDINGELEMENTPROXY('guid-3holes',$,'Grille',$,$,$,#14,$);

            #21=IFCINDEXEDPOLYGONALFACEWITHVOIDS((1,2,3,4),((17,18,19,20)));
            #22=IFCPOLYGONALFACESET(#10,.F.,(#21),$);
            #23=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#22));
            #24=IFCPRODUCTDEFINITIONSHAPE($,$,(#23));
            #25=IFCBUILDINGELEMENTPROXY('guid-crossing-hole',$,'Bad',$,$,$,#24,$);
            """,
            "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n#4=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#2);\n#5=IFCCONVERSIONBASEDUNIT(#6,.LENGTHUNIT.,'FOOT',#4);\n#6=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);\n#3=IFCUNITASSIGNMENT((#5));");

        using var doc = IfcDocument.Open(path);
        Assert.That(doc.TryGetProduct("guid-3holes", out var okProd), Is.True);
        var ok = doc.Tessellate(okProd);
        Assert.That(ok.Omission, Is.EqualTo(IfcOmissionReason.None));
        var area = ok.Triangles.Sum(t => (t.B - t.A).Cross(t.C - t.A).Length * 0.5);
        Assert.That(area, Is.EqualTo(100.0 - 3.0).Within(1e-6));

        Assert.That(doc.TryGetProduct("guid-crossing-hole", out var badProd), Is.True);
        var bad = doc.Tessellate(badProd);
        Assert.That(bad.Triangles.Length, Is.EqualTo(0));
        Assert.That(bad.Omission, Is.EqualTo(IfcOmissionReason.UnsupportedItem));
    }

    [Test]
    public void Triangulated_BrepWithVoids_ShellModels_And_MappedItem_Work() {
        var path = this.WriteIfc("kinds", """
            #10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(1.,0.,0.),(0.,1.,0.),(0.,0.,1.)));
            #11=IFCTRIANGULATEDFACESET(#10,$,.F.,((1,3,2),(1,2,4),(2,3,4),(3,1,4)),(1,2,3,4));
            #12=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#11));
            #13=IFCPRODUCTDEFINITIONSHAPE($,$,(#12));
            #14=IFCBUILDINGELEMENTPROXY('guid-tri-tet',$,'Tet',$,$,$,#13,$);

            #20=IFCCARTESIANPOINT((0.,0.,0.)); #21=IFCCARTESIANPOINT((1.,0.,0.));
            #22=IFCCARTESIANPOINT((0.,1.,0.)); #23=IFCCARTESIANPOINT((0.,0.,1.));
            #24=IFCPOLYLOOP((#20,#22,#21)); #25=IFCFACEOUTERBOUND(#24,.T.); #26=IFCFACE((#25));
            #27=IFCPOLYLOOP((#20,#21,#23)); #28=IFCFACEOUTERBOUND(#27,.T.); #29=IFCFACE((#28));
            #30=IFCPOLYLOOP((#21,#22,#23)); #31=IFCFACEOUTERBOUND(#30,.T.); #32=IFCFACE((#31));
            #33=IFCPOLYLOOP((#22,#20,#23)); #34=IFCFACEOUTERBOUND(#33,.T.); #35=IFCFACE((#34));
            #36=IFCCLOSEDSHELL((#26,#29,#32,#35));
            #37=IFCFACETEDBREP(#36);
            #38=IFCSHAPEREPRESENTATION($,'Body','Brep',(#37));
            #39=IFCPRODUCTDEFINITIONSHAPE($,$,(#38));
            #40=IFCBUILDINGELEMENTPROXY('guid-brep',$,'Brep',$,$,$,#39,$);

            #41=IFCOPENSHELL((#26));
            #42=IFCSHELLBASEDSURFACEMODEL((#41));
            #43=IFCSHAPEREPRESENTATION($,'Body','SurfaceModel',(#42));
            #44=IFCPRODUCTDEFINITIONSHAPE($,$,(#43));
            #45=IFCBUILDINGELEMENTPROXY('guid-open-sheet',$,'Sheet',$,$,$,#44,$);

            #50=IFCCARTESIANPOINT((10.,0.,0.));
            #51=IFCDIRECTION((0.,0.,1.));
            #52=IFCDIRECTION((0.,1.,0.));
            #53=IFCAXIS2PLACEMENT3D(#50,#51,#52);
            #54=IFCREPRESENTATIONMAP(#53,#12);
            #55=IFCDIRECTION((-1.,0.,0.));
            #56=IFCCARTESIANPOINT((100.,0.,0.));
            #57=IFCCARTESIANTRANSFORMATIONOPERATOR3D(#55,$,#56,$,$);
            #58=IFCMAPPEDITEM(#54,#57);
            #59=IFCSHAPEREPRESENTATION($,'Body','MappedRepresentation',(#58));
            #60=IFCPRODUCTDEFINITIONSHAPE($,$,(#59));
            #61=IFCBUILDINGELEMENTPROXY('guid-mapped',$,'Mapped',$,$,$,#60,$);
            """,
            "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n#4=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#2);\n#5=IFCCONVERSIONBASEDUNIT(#6,.LENGTHUNIT.,'FOOT',#4);\n#6=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);\n#3=IFCUNITASSIGNMENT((#5));");

        using var doc = IfcDocument.Open(path);

        Assert.That(doc.TryGetProduct("guid-tri-tet", out var tet), Is.True);
        var tetRes = doc.Tessellate(tet);
        Assert.That(tetRes.Omission, Is.EqualTo(IfcOmissionReason.None));
        Assert.That(tetRes.IsSolid, Is.True);
        Assert.That(tetRes.Triangles.Length, Is.EqualTo(4));

        Assert.That(doc.TryGetProduct("guid-brep", out var brep), Is.True);
        var brepRes = doc.Tessellate(brep);
        Assert.That(brepRes.Omission, Is.EqualTo(IfcOmissionReason.None));
        Assert.That(brepRes.IsSolid, Is.True);
        Assert.That(brepRes.Triangles.Length, Is.EqualTo(4));

        Assert.That(doc.TryGetProduct("guid-open-sheet", out var sheet), Is.True);
        var sheetRes = doc.Tessellate(sheet);
        Assert.That(sheetRes.Omission, Is.EqualTo(IfcOmissionReason.None));
        Assert.That(sheetRes.IsSolid, Is.False);
        Assert.That(sheetRes.Triangles.Length, Is.EqualTo(1));

        // MappedItem: origin(10,0,0) rotated +90 Z sends (1,0,0) -> (10,1,0); then Axis1=(-1,0,0), Axis2=default(+Y), origin=(100,0,0) sends (10,1,0) -> (90,1,0).
        Assert.That(doc.TryGetProduct("guid-mapped", out var mapped), Is.True);
        Assert.That(doc.IsExactlyFaceted(mapped), Is.True);
        var mappedRes = doc.Tessellate(mapped);
        Assert.That(mappedRes.Omission, Is.EqualTo(IfcOmissionReason.None));
        Assert.That(mappedRes.IsSolid, Is.True);
        Assert.That(mappedRes.Bounds.MinX, Is.EqualTo(90.0).Within(1e-9));
        Assert.That(mappedRes.Bounds.MaxX, Is.EqualTo(91.0).Within(1e-9));
        Assert.That(mappedRes.Bounds.MinY, Is.EqualTo(0.0).Within(1e-9));
        Assert.That(mappedRes.Bounds.MaxY, Is.EqualTo(1.0).Within(1e-9));
    }

    [Test]
    public void ClosedBodyDetection_HandlesTJunctionAndFlippedWinding_RejectsOpenAndCoplanarCard() {
        // Cube [0,2]^3 where top face z=2 has a T-junction midpoint (1,0,2) along edge (0,0,2)-(2,0,2) while front face uses the single edge.
        var tris = new List<Triangle3> {
            // Bottom z=0 (outward -Z)
            new(new(0,0,0), new(0,2,0), new(2,2,0)), new(new(0,0,0), new(2,2,0), new(2,0,0)),
            // Front y=0 (outward -Y): single edge from (0,0,2) to (2,0,2)
            new(new(0,0,0), new(2,0,0), new(2,0,2)), new(new(0,0,0), new(2,0,2), new(0,0,2)),
            // Back y=2 (outward +Y)
            new(new(2,2,0), new(0,2,0), new(0,2,2)), new(new(2,2,0), new(0,2,2), new(2,2,2)),
            // Left x=0 (outward -X)
            new(new(0,2,0), new(0,0,0), new(0,0,2)), new(new(0,2,0), new(0,0,2), new(0,2,2)),
            // Right x=2 (outward +X)
            new(new(2,0,0), new(2,2,0), new(2,2,2)), new(new(2,0,0), new(2,2,2), new(2,0,2)),
            // Top z=2 (outward +Z) split at T-junction (1,0,2)
            new(new(0,0,2), new(1,0,2), new(2,2,2)),
            new(new(1,0,2), new(2,0,2), new(2,2,2)),
            new(new(0,0,2), new(2,2,2), new(0,2,2)),
        };
        Assert.That(IfcMath.IsClosedBody(tris, 0, tris.Count), Is.True, "Watertight T-junction solid must pass divergence theorem");

        // Flipped-winding closed cube (swap B/C on half the faces -> net normal != 0, undirected edges all even >= 2)
        var flipped = new List<Triangle3>(Box(new(0, 0, 0), new(2, 2, 2), 0));
        for (var i = 0; i < 6; i++) flipped[i] = new(flipped[i].A, flipped[i].C, flipped[i].B);
        Assert.That(IfcMath.IsClosedBody(flipped, 0, flipped.Count), Is.True, "Closed shell with flipped faces must classify as Solid");

        // Open L-sheet (4 triangles, 2 perpendicular faces)
        var openSheet = new List<Triangle3> {
            new(new(0,0,0), new(2,0,0), new(2,2,0)), new(new(0,0,0), new(2,2,0), new(0,2,0)),
            new(new(0,0,0), new(0,0,2), new(2,0,2)), new(new(0,0,0), new(2,0,2), new(2,0,0)),
        };
        Assert.That(IfcMath.IsClosedBody(openSheet, 0, openSheet.Count), Is.False);

        // Coplanar double-sided card (zero thickness, 4 tris)
        var card = new List<Triangle3> {
            new(new(0,0,0), new(2,0,0), new(2,2,0)), new(new(0,0,0), new(2,2,0), new(0,2,0)),
            new(new(0,0,0), new(2,2,0), new(2,0,0)), new(new(0,0,0), new(0,2,0), new(2,2,0)),
        };
        Assert.That(IfcMath.IsClosedBody(card, 0, card.Count), Is.False, "Flat coplanar card has no enclosed 3D volume");
    }

    [Test]
    public void NonFaceted_Mixed_Booleans_Openings_And_CurvedFaces_FallBackWholeToNative() {
        var path = this.WriteIfc("fallbacks", """
            #10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(1.,0.,0.),(0.,1.,0.),(0.,0.,1.)));
            #11=IFCTRIANGULATEDFACESET(#10,$,.T.,((1,3,2),(1,2,4),(2,3,4),(3,1,4)),$);
            #12=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#11));
            #13=IFCPRODUCTDEFINITIONSHAPE($,$,(#12));

            #20=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.,1.);
            #21=IFCDIRECTION((0.,0.,1.));
            #22=IFCEXTRUDEDAREASOLID(#20,$,#21,2.);
            #23=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#22));
            #24=IFCPRODUCTDEFINITIONSHAPE($,$,(#23));
            #25=IFCWALL('guid-extrusion',$,'W',$,$,$,#24,$);

            #30=IFCSHAPEREPRESENTATION($,'Body','Brep',(#11,#22));
            #31=IFCPRODUCTDEFINITIONSHAPE($,$,(#30));
            #32=IFCWALL('guid-mixed',$,'Mixed',$,$,$,#31,$);

            #35=IFCBOOLEANCLIPPINGRESULT(.DIFFERENCE.,#22,#22);
            #36=IFCSHAPEREPRESENTATION($,'Body','Clipping',(#35));
            #37=IFCPRODUCTDEFINITIONSHAPE($,$,(#36));
            #38=IFCWALL('guid-bool',$,'Bool',$,$,$,#37,$);

            #40=IFCWALL('guid-voided',$,'Voided',$,$,$,#13,$);
            #41=IFCOPENINGELEMENT('guid-opening',$,'Op',$,$,$,#13,$);
            #42=IFCRELVOIDSELEMENT('rel-void',$,$,$,#40,#41);

            #45=IFCSPACE('guid-space',$,'Sp',$,$,$,#13,$);

            #50=IFCCARTESIANPOINT((0.,0.,0.)); #51=IFCCARTESIANPOINT((1.,0.,0.));
            #52=IFCPOLYLINE((#50,#51));
            #53=IFCSHAPEREPRESENTATION($,'Axis','Curve2D',(#52));
            #54=IFCPRODUCTDEFINITIONSHAPE($,$,(#53));
            #55=IFCBEAM('guid-curve',$,'C',$,$,$,#54,$);

            #60=IFCFACESURFACE((#61),#62,.T.);
            #61=IFCFACEOUTERBOUND(#63,.T.);
            #62=IFCPLANE($);
            #63=IFCEDGELOOP(());
            #64=IFCOPENSHELL((#60));
            #65=IFCSHELLBASEDSURFACEMODEL((#64));
            #66=IFCSHAPEREPRESENTATION($,'Body','SurfaceModel',(#65));
            #67=IFCPRODUCTDEFINITIONSHAPE($,$,(#66));
            #68=IFCBUILDINGELEMENTPROXY('guid-facesurf',$,'FS',$,$,$,#67,$);
            """);

        using var doc = IfcDocument.Open(path);

        static void AssertFallback(IfcDocument d, string guid, IfcOmissionReason expected) {
            Assert.That(d.TryGetProduct(guid, out var p), Is.True, guid);
            var res = d.Tessellate(p);
            Assert.That(res.Triangles.Length, Is.EqualTo(0), $"{guid} must emit zero triangles");
            Assert.That(res.Omission, Is.EqualTo(expected), guid);
        }

        AssertFallback(doc, "guid-extrusion", IfcOmissionReason.UnsupportedItem);
        AssertFallback(doc, "guid-mixed", IfcOmissionReason.UnsupportedItem);
        AssertFallback(doc, "guid-bool", IfcOmissionReason.HasBoolean);
        AssertFallback(doc, "guid-voided", IfcOmissionReason.HasOpening);
        AssertFallback(doc, "guid-opening", IfcOmissionReason.OpeningElement);
        AssertFallback(doc, "guid-space", IfcOmissionReason.SpaceVolume);
        AssertFallback(doc, "guid-curve", IfcOmissionReason.CurveOnly);
        AssertFallback(doc, "guid-facesurf", IfcOmissionReason.UnsupportedItem);
    }

    [Test]
    public void Assemblies_AggregateDirectGeometricChildrenOnly_AndFallBackWholeOnAnyUnsupportedOrVoidedChild() {
        var path = this.WriteIfc("assemblies", """
            #10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(1.,0.,0.),(0.,1.,0.),(0.,0.,1.)));
            #11=IFCTRIANGULATEDFACESET(#10,$,.T.,((1,3,2),(1,2,4),(2,3,4),(3,1,4)),$);
            #12=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#11));
            #13=IFCPRODUCTDEFINITIONSHAPE($,$,(#12));

            #20=IFCLOCALPLACEMENT($,#21); #21=IFCAXIS2PLACEMENT3D(#22,$,$); #22=IFCCARTESIANPOINT((10.,0.,0.));
            #23=IFCLOCALPLACEMENT($,#24); #24=IFCAXIS2PLACEMENT3D(#25,$,$); #25=IFCCARTESIANPOINT((20.,0.,0.));
            #26=IFCLOCALPLACEMENT($,#27); #27=IFCAXIS2PLACEMENT3D(#28,$,$); #28=IFCCARTESIANPOINT((50.,0.,0.));

            #30=IFCBEAM('child-1',$,'B1',$,$,#20,#13,$);
            #31=IFCBEAM('child-2',$,'B2',$,$,#23,#13,$);
            #32=IFCBEAM('sub-child',$,'B3',$,$,#26,#13,$);

            #40=IFCELEMENTASSEMBLY('sub-asm',$,'Sub',$,$,$,$,$,$,$);
            #41=IFCRELAGGREGATES('rel-sub',$,$,$,#40,(#32));

            #42=IFCELEMENTASSEMBLY('parent-both',$,'Parent',$,$,$,$,$,$,$);
            #43=IFCRELAGGREGATES('rel-parent',$,$,$,#42,(#30,#31,#40));

            #50=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.,1.); #51=IFCDIRECTION((0.,0.,1.));
            #52=IFCEXTRUDEDAREASOLID(#50,$,#51,1.);
            #53=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#52)); #54=IFCPRODUCTDEFINITIONSHAPE($,$,(#53));
            #55=IFCBEAM('child-ext',$,'Ext',$,$,$,#54,$);
            #56=IFCELEMENTASSEMBLY('asm-mixed',$,'Mixed',$,$,$,$,$,$,$);
            #57=IFCRELAGGREGATES('rel-mixed',$,$,$,#56,(#30,#55));

            #60=IFCBEAM('child-voided',$,'V',$,$,$,#13,$);
            #61=IFCOPENINGELEMENT('op-1',$,'O',$,$,$,#13,$);
            #62=IFCRELVOIDSELEMENT('rel-v',$,$,$,#60,#61);
            #63=IFCELEMENTASSEMBLY('asm-voided',$,'VoidAsm',$,$,$,$,$,$,$);
            #64=IFCRELAGGREGATES('rel-va',$,$,$,#63,(#30,#60));
            """,
            "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n#4=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#2);\n#5=IFCCONVERSIONBASEDUNIT(#6,.LENGTHUNIT.,'FOOT',#4);\n#6=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);\n#3=IFCUNITASSIGNMENT((#5));");

        using var doc = IfcDocument.Open(path);
        Assert.That(doc.TryGetProduct("parent-both", out var parent), Is.True);
        Assert.That(parent.IsAssembly, Is.True);
        Assert.That(doc.IsExactlyFaceted(parent), Is.True);
        var pRes = doc.Tessellate(parent);
        Assert.That(pRes.Omission, Is.EqualTo(IfcOmissionReason.None));
        Assert.That(pRes.IsSolid, Is.True);
        // Must contain ONLY direct children (child-1 @ x=10..11, child-2 @ x=20..21), NOT sub-asm's child @ x=50..51.
        Assert.That(pRes.Triangles.Length, Is.EqualTo(8));
        Assert.That(pRes.Bounds.MinX, Is.EqualTo(10.0).Within(1e-9));
        Assert.That(pRes.Bounds.MaxX, Is.EqualTo(21.0).Within(1e-9));

        Assert.That(doc.TryGetProduct("sub-asm", out var sub), Is.True);
        var sRes = doc.Tessellate(sub);
        Assert.That(sRes.Triangles.Length, Is.EqualTo(4));
        Assert.That(sRes.Bounds.MinX, Is.EqualTo(50.0).Within(1e-9));

        Assert.That(doc.TryGetProduct("asm-mixed", out var mixed), Is.True);
        Assert.That(doc.IsExactlyFaceted(mixed), Is.False);
        Assert.That(doc.Tessellate(mixed).Omission, Is.EqualTo(IfcOmissionReason.UnsupportedItem));

        Assert.That(doc.TryGetProduct("asm-voided", out var voided), Is.True);
        Assert.That(doc.IsExactlyFaceted(voided), Is.False);
        Assert.That(doc.Tessellate(voided).Omission, Is.EqualTo(IfcOmissionReason.HasOpening));
    }

    [Test]
    public void FileShareDelete_AllowsRenameWhileOpen() {
        var path = this.WriteIfc("share", "#10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));");
        var renamed = Path.Combine(this._tempDir, "renamed.ifc");
        using var doc = IfcDocument.Open(path);
        Assert.DoesNotThrow(() => File.Move(path, renamed));
        Assert.That(File.Exists(renamed), Is.True);
    }

    [Test]
    public void FrameCheck_Freshness_CornerSelection_And_Tolerance() {
        var t0 = new DateTime(2026, 12, 1, 10, 0, 0, DateTimeKind.Utc);
        Assert.That(IfcFrameCheck.CheckFreshness(false, null, t0)?.FallbackReason, Is.EqualTo("ifc-file-missing"));
        Assert.That(IfcFrameCheck.CheckFreshness(true, t0.AddMinutes(1), t0)?.FallbackReason, Is.EqualTo("ifc-newer-than-link"));
        Assert.That(IfcFrameCheck.CheckFreshness(true, t0, t0), Is.Null);

        var ok = Enumerable.Range(0, 8).Select(i => new IfcFrameSample($"g{i}",
            new Aabb(i, 0, 0, i + 1, 1, 1), new Aabb(i + 0.002, 0, 0, i + 1.002, 1, 1))).ToList();
        Assert.That(IfcFrameCheck.Evaluate(ok).Passed, Is.True);

        Assert.That(IfcFrameCheck.Evaluate(ok.Take(7).ToList()).FallbackReason, Is.EqualTo("too-few-matches"));

        var bad = ok.Take(7).Append(new IfcFrameSample("g7", new Aabb(7, 0, 0, 8, 1, 1), new Aabb(7.004, 0, 0, 8, 1, 1))).ToList();
        var badRes = IfcFrameCheck.Evaluate(bad);
        Assert.That(badRes.Passed, Is.False);
        Assert.That(badRes.FallbackReason, Is.EqualTo("frame-mismatch"));
        Assert.That(badRes.WorstGlobalId, Is.EqualTo("g7"));
    }

    [Test]
    public void DuplicateGlobalIds_And_UnknownPlacements_FallBackToNative() {
        var path = this.WriteIfc("dup-and-placement", """
            #10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(1.,0.,0.),(0.,1.,0.),(0.,0.,1.)));
            #11=IFCTRIANGULATEDFACESET(#10,$,.T.,((1,3,2),(1,2,4),(2,3,4),(3,1,4)),$);
            #12=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#11));
            #13=IFCPRODUCTDEFINITIONSHAPE($,$,(#12));

            #20=IFCLOCALPLACEMENT($,#21); #21=IFCAXIS2PLACEMENT3D(#22,$,$); #22=IFCCARTESIANPOINT((10.,0.,0.));
            #23=IFCLOCALPLACEMENT($,#24); #24=IFCAXIS2PLACEMENT3D(#25,$,$); #25=IFCCARTESIANPOINT((20.,0.,0.));
            #26=IFCGRIDPLACEMENT(#27,$); #27=IFCVIRTUALGRIDINTERSECTION((#28,#29),(0.,0.,0.));
            #28=IFCGRIDAXIS('A',$,.T.); #29=IFCGRIDAXIS('1',$,.T.);
            #30=IFCLOCALPLACEMENT(#26,#21);

            #40=IFCBEAM('dup-prod',$,'P1',$,$,#20,#13,$);
            #41=IFCBEAM('dup-prod',$,'P2',$,$,#23,#13,$);
            #42=IFCBEAM('uniq-child-1',$,'C1',$,$,#20,#13,$);
            #43=IFCBEAM('uniq-child-2',$,'C2',$,$,#23,#13,$);
            #44=IFCSTAIR('dup-stair',$,'S1',$,$,#20,$,$,.NOTDEFINED.);
            #45=IFCRELAGGREGATES('r1',$,$,$,#44,(#42));
            #46=IFCSTAIR('dup-stair',$,'S2',$,$,#23,$,$,.NOTDEFINED.);
            #47=IFCRELAGGREGATES('r2',$,$,$,#46,(#43));
            #48=IFCBEAM('dup-mixed',$,'M1',$,$,#20,#13,$);
            #49=IFCELEMENTASSEMBLY('dup-mixed',$,'M2',$,$,#23,$,$,$,$);
            #50=IFCRELAGGREGATES('r3',$,$,$,#49,(#42));

            #51=IFCBEAM('uniq-ok',$,'OK',$,$,#20,#13,$);
            #52=IFCBEAM('grid-direct',$,'G1',$,$,#26,#13,$);
            #53=IFCBEAM('grid-parent',$,'G2',$,$,#30,#13,$);
            """,
            "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n#4=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#2);\n#5=IFCCONVERSIONBASEDUNIT(#6,.LENGTHUNIT.,'FOOT',#4);\n#6=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);\n#3=IFCUNITASSIGNMENT((#5));");

        using var doc = IfcDocument.Open(path);
        // Any GlobalId seen more than once (products, assemblies, or mixed) is dropped from lookup so Revit reads it natively.
        Assert.That(doc.TryGetProduct("dup-prod", out _), Is.False);
        Assert.That(doc.TryGetProduct("dup-stair", out _), Is.False);
        Assert.That(doc.TryGetProduct("dup-mixed", out _), Is.False);

        // Unique products remain resolvable and tessellate cleanly.
        Assert.That(doc.TryGetProduct("uniq-ok", out var ok), Is.True);
        Assert.That(doc.IsExactlyFaceted(ok), Is.True);
        Assert.That(doc.Tessellate(ok).Omission, Is.EqualTo(IfcOmissionReason.None));
        Assert.That(doc.TryGetProduct("uniq-child-1", out _), Is.True);

        // Unknown placement entities (direct or inherited) reject cleanly rather than placing at origin.
        Assert.That(doc.TryGetProduct("grid-direct", out var g1), Is.True);
        Assert.That(doc.IsExactlyFaceted(g1), Is.False);
        Assert.That(doc.Tessellate(g1).Omission, Is.EqualTo(IfcOmissionReason.UnsupportedItem));
        Assert.That(doc.TryGetProduct("grid-parent", out var g2), Is.True);
        Assert.That(doc.IsExactlyFaceted(g2), Is.False);
        Assert.That(doc.Tessellate(g2).Omission, Is.EqualTo(IfcOmissionReason.UnsupportedItem));
    }

    [Test]
    public void EmitRow_PreservesEnclosingIfcSolid_And_IfcKeyNeverAliasesNative() {
        // Focus duct at (0,0,0)..(1,1,1); long enclosing Generic Model [-5,50]x[-5,5]x[-5,5] whose far cap at x=50
        // is 49 ft away with small triangle reach (~9.4 ft < 49 - 10), so only PrimKind.Solid's ContainingBodyMask keeps it whole.
        var ductBox = new Aabb(0, 0, 0, 1, 1, 1);
        var ductTris = Box(new(0, 0, 0), new(1, 1, 1), 0);
        var proximity = Bvh<Triangle3>.Build(ductTris);
        var focusIndex = new SceneFocusIndex([ductBox]);
        var emptyRuns = new SceneFocusIndex([]);
        var crop = ductBox.Expand(10.0);

        var envBox = new Aabb(-5, -5, -5, 50, 5, 5);
        var envTris = Box(new(-5, -5, -5), new(50, 5, 5), 0);
        var solidRow = new PrimRow(1, 2, "env-1", "Generic Models", PrimKind.Solid, envBox, envTris.Length);
        var meshRow = solidRow with { Kind = PrimKind.Mesh };

        // Direct picture emission (shared SceneProjector.EmitRow): Solid survives past 10 ft whole; Mesh trims the far cap.
        var solidEmit = SceneProjector.EmitRow(solidRow, envTris, 0, envTris.Length, crop, proximity, focusIndex,
            emptyRuns, hasRuns: false, padding: 10.0, isFocus: false, clip: false, remainingBudget: 1000, writer: null, static () => { });
        Assert.That(solidEmit.Count, Is.EqualTo(12), "Enclosing IFC Solid must survive proximity trim whole");

        var meshEmit = SceneProjector.EmitRow(meshRow, envTris, 0, envTris.Length, crop, proximity, focusIndex,
            emptyRuns, hasRuns: false, padding: 10.0, isFocus: false, clip: false, remainingBudget: 1000, writer: null, static () => { });
        Assert.That(meshEmit.Count, Is.LessThan(12), "Open PrimKind.Mesh far cap past 10 ft must trim");

        // In-process session memory keys: IFC representation never aliases native representation.
        var ifcKey = new ObservationKey("link-doc", "env-1", "v1", RepresentationKind.IfcMesh);
        var nativeKey = new ObservationKey("link-doc", "env-1", "v1", RepresentationKind.NativeMesh);
        Assert.That(ifcKey, Is.Not.EqualTo(nativeKey));

        // Offline replay stays native-only: native Acquired link evidence answers Clearance normally.
        var hostPlacement = new Placement("host-doc", null);
        var linkPlacement = new Placement("host-doc", "link-1");
        var fence = new DocumentOpenFence("inc-1", "open-1", 0);
        var now = new DateTime(2026, 12, 20, 10, 0, 0, DateTimeKind.Utc);
        double[] idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        var reach = new Aabb(-60, -60, -60, 60, 60, 60);
        var basis = new EvidenceBasis("host-doc", fence, 1, [
            new(hostPlacement, "host-doc", new(RevisionKind.Observed, 1, "h1", null, fence, new("host-doc", "local", fence, 1)), idMat, SceneSourceState.Loaded, ""),
            new(linkPlacement, "link-doc", new(RevisionKind.Observed, 1, "l1", null, fence, new("link-doc", "link", fence, 1)), idMat, SceneSourceState.Loaded, "")
        ]);
        var rules = new SpaceCaptureRules([SourceKind.Host, SourceKind.IfcLink], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: true);
        var ductChunk = SpaceGeometryChunkCodec.Encode(
            new ObservationKey("host-doc", "duct-1", "v1", RepresentationKind.NativeMesh),
            "Ducts", [new PrimRow(0, 1, "duct-1", "Ducts", PrimKind.Solid, ductBox, ductTris.Length)], ductTris);
        var nativeEnvChunk = SpaceGeometryChunkCodec.Encode(nativeKey, "Generic Models", [solidRow], envTris);
        var nativeSnap = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion, "obs-native", now, SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt, basis,
            [new SpaceSearch([reach], SpaceDetail.Mesh, rules, [])], [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, hostPlacement, "host-doc",
                    [new PlacedElementRef(1, "duct-1", ductChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, ductBox, "Ducts")],
                    null, "Host", null),
                new PlacedSourceSnapshot(1, SourceKind.IfcLink, linkPlacement, "link-doc",
                    [new PlacedElementRef(2, "env-1", nativeEnvChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, envBox, "Generic Models")],
                    99, "Link", null)
            ],
            [ductChunk.Ref, nativeEnvChunk.Ref],
            FocusReadings: [new FocusReading(new SubjectExclusion("host-doc", hostPlacement, "duct-1"), FocusReadingStatus.Present, ductBox)]);
        var clearance = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, nativeSnap, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Clearance,
                Clearance: new SweepClearanceRequest([[2, 0.5, 0.5], [6, 0.5, 0.5]], 0.5, 0.5, 0.25))),
            new Dictionary<string, byte[]>(StringComparer.Ordinal) { [ductChunk.Ref.Sha256] = ductChunk.Bytes, [nativeEnvChunk.Ref.Sha256] = nativeEnvChunk.Bytes });
        Assert.That(clearance.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(clearance.Clearance!.Segments.Single().Verdict, Is.EqualTo("HIT"));
    }

    [Test, Category("LocalIfcPortfolio")]
    public void LocalPortfolio_CompletenessAndPerformance() {
        var dir = Environment.GetEnvironmentVariable("PE_IFC_PORTFOLIO_DIR");
        if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) Assert.Ignore("Set PE_IFC_PORTFOLIO_DIR to run local IFC portfolio completeness check.");

        var files = Directory.EnumerateFiles(dir, "*.ifc", SearchOption.AllDirectories)
            .Where(p => { var rel = Path.GetRelativePath(dir, p); return !rel.StartsWith(".", StringComparison.Ordinal) && !rel.Contains("/.", StringComparison.Ordinal) && !rel.Contains("\\.", StringComparison.Ordinal); })
            .OrderBy(p => p, StringComparer.Ordinal).ToList();
        Assert.That(files.Count, Is.GreaterThan(0));

        long peakRssBytes = 0;
        foreach (var path in files) {
            var swOpen = Stopwatch.StartNew();
            using var doc = IfcDocument.Open(path);
            swOpen.Stop();

            var swTess = Stopwatch.StartNew();
            int prodServed = 0, prodSolid = 0, prodMesh = 0, asmServed = 0, asmSolid = 0, asmMesh = 0;
            long prodTris = 0, asmTris = 0;
            var prodFallbacks = new Dictionary<IfcOmissionReason, int>();
            var asmFallbacks = new Dictionary<IfcOmissionReason, int>();
            int fastDisagree = 0;

            foreach (var p in doc.Products) {
                var fast = doc.IsExactlyFaceted(p);
                var r = doc.Tessellate(p);
                if (r.Omission == IfcOmissionReason.None) {
                    prodServed++; prodTris += r.Triangles.Length;
                    if (r.IsSolid) prodSolid++; else prodMesh++;
                    if (!fast) fastDisagree++;
                } else {
                    prodFallbacks[r.Omission] = prodFallbacks.GetValueOrDefault(r.Omission) + 1;
                }
            }
            foreach (var a in doc.Assemblies) {
                var fast = doc.IsExactlyFaceted(a);
                var r = doc.Tessellate(a);
                if (r.Omission == IfcOmissionReason.None) {
                    asmServed++; asmTris += r.Triangles.Length;
                    if (r.IsSolid) asmSolid++; else asmMesh++;
                    if (!fast) fastDisagree++;
                } else {
                    asmFallbacks[r.Omission] = asmFallbacks.GetValueOrDefault(r.Omission) + 1;
                }
            }
            swTess.Stop();

            var rss = Process.GetCurrentProcess().WorkingSet64;
            if (rss > peakRssBytes) peakRssBytes = rss;

            Assert.That(prodServed + prodFallbacks.Values.Sum(), Is.EqualTo(doc.Products.Count), path);
            Assert.That(asmServed + asmFallbacks.Values.Sum(), Is.EqualTo(doc.Assemblies.Count), path);
            Assert.That(fastDisagree, Is.EqualTo(0), $"IsExactlyFaceted returned false on tessellated item in {Path.GetFileName(path)}");

            var fbText = string.Join(",", prodFallbacks.OrderBy(kv => kv.Key).Select(kv => $"{kv.Key}={kv.Value}"));
            TestContext.Progress.WriteLine(
                $"FILE={Path.GetFileName(path)} MB={new FileInfo(path).Length / 1048576.0:F1} openMs={swOpen.Elapsed.TotalMilliseconds:F0} tessMs={swTess.Elapsed.TotalMilliseconds:F0} " +
                $"prod={prodServed}/{doc.Products.Count} (solid={prodSolid},mesh={prodMesh},tris={prodTris}) " +
                $"asm={asmServed}/{doc.Assemblies.Count} (solid={asmSolid},mesh={asmMesh},tris={asmTris}) fb=[{fbText}] rssMB={rss / 1048576.0:F0}");
        }
        TestContext.Progress.WriteLine($"PEAK_RSS_MB={peakRssBytes / 1048576.0:F0} FILES={files.Count}");
    }
}
