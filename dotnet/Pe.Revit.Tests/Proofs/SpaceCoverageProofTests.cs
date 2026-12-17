using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Tests;

/// <summary>Native witnesses for PI-P1: an unread placement never certifies. Clearance itself answers in Pe.Space.</summary>
public sealed class SpaceCoverageProofTests {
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
            var box = new Aabb(-1, -1, -1, 8, 4, 4);
            var world = SpaceWorld.Prepare(document, box);
            var kept = world.Partitions.SelectMany(p => p.Prims
                .Where(row => p.Wants(filter, row) && row.Box.Overlaps(box))
                .Select(row => p.HandleFor(row).LinkInstanceUniqueId));
            var evidence = world.EvidenceFor(world.Partitions, filter);
            Assert.That(kept, Is.EquivalentTo(new[] { first.UniqueId, second.UniqueId }));
            Assert.That(evidence.Sources.Count, Is.EqualTo(3));
            Assert.That(evidence.Resolved.Exclusions.Single().SubjectUniqueId, Is.EqualTo(host.UniqueId));
            ((RevitLinkType)document.GetElement(type)).Unload(null);
            var unreadWorld = SpaceWorld.Prepare(document, box);
            var unread = new { Evidence = unreadWorld.EvidenceFor(unreadWorld.Partitions, Filter.Default) };
            var status = SpaceView.Status(document);
            Assert.That(unread.Evidence.Sources.Where(s => s.Availability != SceneSourceState.Loaded).Select(s => s.Placement.LinkUniqueId),
                Is.EquivalentTo(new[] { first.UniqueId, second.UniqueId }));
            Assert.That(unread.Evidence.Coverage.Count(g => g.Reason == CoverageReason.SourceUnread), Is.EqualTo(2));
            Assert.That(SourceObservations.SameSources(status.Evidence.Sources, unread.Evidence.Sources), Is.True);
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
}
