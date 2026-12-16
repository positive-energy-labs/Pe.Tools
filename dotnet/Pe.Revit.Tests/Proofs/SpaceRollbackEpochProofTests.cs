using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>A group rollback can restore geometry with no changed ids; the production filter must admit it.</summary>
public sealed class SpaceRollbackEpochProofTests {
    [Test]
    public void ProductionTrackerAdvancesRevisionAfterEmptyGroupRollback(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        DocumentCacheMaintenance.Wire(tracker);
        SpaceWorld.Wire(tracker);
        var changedIds = -1;
        tracker.Changed += (_, change) => changedIds = change.GetAddedElementIds().Count
            + change.GetModifiedElementIds().Count + change.GetDeletedElementIds().Count;
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var directory = Path.Combine(Path.GetTempPath(), "pe-rollback-epoch-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        try {
            DirectShape subject;
            using (var transaction = new Transaction(document, "Create rollback witness")) {
                transaction.Start();
                using var loop = new CurveLoop();
                var points = new[] { XYZ.Zero, XYZ.BasisX, new XYZ(1, 1, 0), XYZ.BasisY };
                for (var i = 0; i < points.Length; i++)
                    loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
                using var body = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
                subject = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
                subject.SetShape([body]);
                transaction.Commit();
            }
            document.SaveAs(Path.Combine(directory, "host.rvt"));
            var before = Read();
            var uid = subject.UniqueId;
            var corridor = new RouteRequest([-3, -6, -2, 4, 7, 3],
                new([0.5, -5, 0.5], [0, 1, 0], 1), new([0.5, 6, 0.5], [0, -1, 0], 1),
                0.5, 0.5, 0.1, 0.5, 1, CheckPolyline: [[0.5, -5, 0.5], [0.5, 6, 0.5]]);
            using (var group = new TransactionGroup(document, "Restore geometry witness")) {
                group.Start();
                var basis = PeDocumentIdentity.Observe(document);
                using (var transaction = new Transaction(document, "Move rollback witness")) {
                    transaction.Start();
                    ElementTransformUtils.MoveElement(document, subject.Id, new XYZ(10, 0, 0));
                    transaction.Commit();
                }
                var moved = PeDocumentIdentity.Observe(document);
                Assert.That(moved.Fence, Is.EqualTo(basis.Fence));
                Assert.That(moved.Revision, Is.GreaterThan(basis.Revision));
                Assert.That(Read(), Is.Not.EqualTo(before));
                var clear = Routing.Route(document, corridor);
                Assert.That(clear.Certified.Single().Verdict, Is.EqualTo(RouteVerdict.Clear));
                Assert.That(clear.Evidence.SearchedRegion, Is.Not.Null);
                Assert.That(Routing.Route(document, corridor).Evidence.Reused, Is.True);
                group.RollBack();
                Assert.That(changedIds, Is.Zero, "Fixture must exercise Revit's empty rollback delta.");
                var restored = PeDocumentIdentity.Observe(document);
                Assert.That(restored.Fence, Is.EqualTo(moved.Fence));
                Assert.That(restored, Is.EqualTo(tracker.Track(document).Basis));
                Assert.That(restored.Revision, Is.GreaterThan(moved.Revision),
                    "Dropping the empty rollback event leaves the moved capture's revision current.");
            }
            var rechecked = Routing.Route(document, corridor);
            Assert.That(rechecked.Evidence.Reused, Is.False);
            Assert.That(rechecked.Evidence.Rebase?.Kind, Is.EqualTo(RegionRebaseKind.Gap));
            Assert.That(rechecked.Certified, Is.Empty);
            var blocked = rechecked.Advisory.Single();
            Assert.That(blocked.Verdict, Is.EqualTo(RouteVerdict.Blocked));
            Assert.That(blocked.Obstacle?.SubjectUniqueId, Is.EqualTo(uid));
            // An open transaction bypasses both session reuse and the saved host pack.
            using (var fresh = new Transaction(document, "Independent corridor read")) {
                fresh.Start();
                var cold = Routing.Route(document, corridor);
                Assert.That(cold.Evidence.Reused, Is.False);
                Assert.That(cold.Advisory.Single().Verdict, Is.EqualTo(blocked.Verdict));
                Assert.That(cold.Advisory.Single().Obstacle, Is.EqualTo(blocked.Obstacle));
                fresh.RollBack();
            }
            Assert.That(Read(), Is.EqualTo(before), "The restored capture must contain the original native geometry.");
            Assert.That(document.IsModified, Is.False);

            byte[] Read() {
                using var output = new MemoryStream();
                Scene.Write(document, new SceneRequest([subject.Id.Value()], FocusOnly: true, ContextRepresentation: SceneContextRepresentation.LinkBoxes), output);
                return output.ToArray();
            }
        } finally {
            document.Close(false);
            if (Directory.Exists(directory)) Directory.Delete(directory, true);
        }
    }
}
