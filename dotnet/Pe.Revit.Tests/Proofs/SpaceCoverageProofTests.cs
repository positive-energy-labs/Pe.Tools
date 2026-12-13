using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Tests;

/// <summary>Native witnesses for PI-P1: closed-manifold containment detects interior hits, while open shells and unread sources never falsely certify clearance.</summary>
public sealed class SpaceCoverageProofTests {
    [Test]
    public void Contained_profile_detects_closed_solid_hit_and_reports_unknown_inside_open_shell(UIApplication uiApplication) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            using (var transaction = new Transaction(document, "Closed box around sweep")) {
                transaction.Start();
                Block(document, 0, 20);
                transaction.Commit();
            }
            var answer = Verbs.Sweep(document, [new XYZ(8, 10, 10), new XYZ(12, 10, 10)], 1, 1, 1);
            var segment = answer.Segments.Single();
            Assert.Multiple(() => {
                Assert.That(answer.Evidence.Acquisition.Single().Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));
                Assert.That(answer.Evidence.Coverage, Is.Empty);
                Assert.That(segment.Verdict, Is.EqualTo("HIT"));
                Assert.That(segment.MinGapFt, Is.LessThan(0));
                Assert.That(segment.SurfaceObservation, Is.EqualTo("contained"));
                Assert.That(segment.ClearanceReason, Is.EqualTo("inside-solid"));
                Assert.That(segment.Witnesses, Is.Not.Null);
                Assert.That(segment.Witnesses!.Single().Relation, Is.EqualTo("INSIDE"));
            });
            var witness = Verbs.Sweep(document, [new XYZ(-2, 10, 10), new XYZ(2, 10, 10)], 1, 1, 1).Segments.Single();
            Assert.That(witness.Nearest, Is.Not.Null);
            Assert.That(witness.MinGapFt, Is.Not.Null);
            Assert.That(witness.SurfaceObservation, Is.EqualTo("observed"));

            // Now place an open (5-face, non-manifold) enclosure far away and sweep inside its AABB:
            // closed-manifold check must refuse to certify CLEAR and report honest UNKNOWN.
            using (var transaction = new Transaction(document, "Open 5-face shell around sweep")) {
                transaction.Start();
                OpenShell(document, 100, 20);
                transaction.Commit();
            }
            var openAnswer = Verbs.Sweep(document, [new XYZ(108, 10, 10), new XYZ(112, 10, 10)], 1, 1, 1);
            var openSegment = openAnswer.Segments.Single();
            Assert.Multiple(() => {
                Assert.That(openSegment.Verdict, Is.EqualTo("UNKNOWN"));
                Assert.That(openSegment.MinGapFt, Is.Null);
                Assert.That(openSegment.SurfaceObservation, Is.EqualTo("none-observed"));
                Assert.That(openSegment.ClearanceReason, Is.EqualTo("non-manifold-enclosure"));
            });
        } finally { document.Close(false); }
    }

    [Test]
    public void Qualified_exclusion_keeps_both_link_placements_and_unread_sources(UIApplication uiApplication) {
        var path = Path.Combine(Path.GetTempPath(), "evidence-placement-" + Guid.NewGuid().ToString("N") + ".rvt");
        var source = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            using (var transaction = new Transaction(source, "Link obstacle")) {
                transaction.Start(); Block(source, 0, 2); transaction.Commit();
            }
            source.SaveAs(path);
        } finally { source.Close(false); }
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape host;
            RevitLinkInstance first, second;
            ElementId type;
            using (var transaction = new Transaction(document, "Host and two transformed placements")) {
                transaction.Start();
                host = Block(document, 0, 2);
                using var options = new RevitLinkOptions(false);
                type = RevitLinkType.Create(document, ModelPathUtils.ConvertUserVisiblePathToModelPath(path), options).ElementId;
                first = RevitLinkInstance.Create(document, type);
                second = RevitLinkInstance.Create(document, type);
                ElementTransformUtils.MoveElement(document, second.Id, new XYZ(4, 0, 0));
                transaction.Commit();
            }
            var filter = new Filter(Exclusions: [new(PeDocumentIdentity.KeyOf(document).Value, new(PeDocumentIdentity.KeyOf(document).Value, null), host.UniqueId)]);
            var census = Verbs.Census(document, new Aabb(-1, -1, -1, 8, 4, 4), filter);
            Assert.That(census.Top.Select(t => t.Handle.LinkInstanceUniqueId), Is.EquivalentTo(new[] { first.UniqueId, second.UniqueId }));
            Assert.That(census.Evidence.Sources.Count, Is.EqualTo(3));
            Assert.That(census.Evidence.Resolved.Exclusions.Single().SubjectUniqueId, Is.EqualTo(host.UniqueId));
            ((RevitLinkType)document.GetElement(type)).Unload(null);
            var unread = Verbs.Census(document, new Aabb(-1, -1, -1, 8, 4, 4));
            var status = SpaceView.Status(document);
            Assert.That(unread.Evidence.Sources.Where(s => s.Availability != SceneSourceState.Loaded).Select(s => s.Placement.LinkUniqueId),
                Is.EquivalentTo(new[] { first.UniqueId, second.UniqueId }));
            Assert.That(unread.Evidence.Coverage.Count(g => g.Reason == CoverageReason.SourceUnread), Is.EqualTo(2));
            Assert.That(status.Evidence.SameSources(unread.Evidence), Is.True);
            Assert.That(status.Evidence.Resolved.AcquisitionRequested, Is.False);
        } finally {
            document.Close(false);
            if (File.Exists(path)) File.Delete(path);
        }
    }

    private static DirectShape Block(Document document, double x, double size) {
        using var loop = new CurveLoop();
        XYZ[] points = [new(x, 0, 0), new(x + size, 0, 0), new(x + size, size, 0), new(x, size, 0)];
        for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, size);
        var shape = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
        shape.SetShape([solid]);
        return shape;
    }

    private static DirectShape OpenShell(Document document, double x, double size) {
        var builder = new TessellatedShapeBuilder();
        builder.OpenConnectedFaceSet(false);
        XYZ p000 = new(x, 0, 0), p100 = new(x + size, 0, 0), p110 = new(x + size, size, 0), p010 = new(x, size, 0);
        XYZ p001 = new(x, 0, size), p101 = new(x + size, 0, size), p111 = new(x + size, size, size), p011 = new(x, size, size);
        // Five faces only (top face omitted -> open boundary, non-manifold shell).
        XYZ[][] faces = [
            [p000, p010, p110, p100],
            [p000, p100, p101, p001],
            [p100, p110, p111, p101],
            [p110, p010, p011, p111],
            [p010, p000, p001, p011],
        ];
        foreach (var face in faces) builder.AddFace(new TessellatedFace(face, ElementId.InvalidElementId));
        builder.CloseConnectedFaceSet();
        builder.Target = TessellatedShapeBuilderTarget.Mesh;
        builder.Fallback = TessellatedShapeBuilderFallback.Salvage;
        builder.Build();
        var result = builder.GetBuildResult();
        var shape = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
        shape.SetShape(result.GetGeometricalObjects());
        return shape;
    }
}
