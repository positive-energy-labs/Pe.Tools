using Pe.Revit;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Families;
using Pe.Shared.RevitData.Space;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>A group rollback can restore geometry with no changed ids; the production filter must admit it.</summary>
public sealed class SpaceRollbackEpochProofTests {
    [Test]
    public void ProductionTrackerAdvancesEpochAfterEmptyGroupRollback(UIApplication uiApplication) {
        using var ownedTracker = DocumentTrackerAccessor.Current is null ? new DocumentTracker(uiApplication) : null;
        var tracker = DocumentTrackerAccessor.Current ?? ownedTracker!;
        DocumentCacheMaintenance.Wire(tracker);
        DocumentClock.Wire(tracker);
        SpaceWorld.Wire(tracker);
        var changedIds = -1;
        Action<TrackedDocument, Autodesk.Revit.DB.Events.DocumentChangedEventArgs> onChanged = (_, change) =>
            changedIds = change.GetAddedElementIds().Count
                + change.GetModifiedElementIds().Count + change.GetDeletedElementIds().Count;
        tracker.Changed += onChanged;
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
            using (var group = new TransactionGroup(document, "Restore geometry witness")) {
                group.Start();
                var epoch = SpaceWorld.Epoch(document);
                using (var transaction = new Transaction(document, "Move rollback witness")) {
                    transaction.Start();
                    ElementTransformUtils.MoveElement(document, subject.Id, new XYZ(10, 0, 0));
                    transaction.Commit();
                }
                Assert.That(SpaceWorld.Epoch(document), Is.EqualTo(epoch + 1),
                    "Idempotent DocumentClock wiring must advance the epoch exactly once per transaction.");
                Assert.That(Read(), Is.Not.EqualTo(before));
                DocShadow.For(document).Store(new FamilySnapshotRecord(1, "unique-rollback-1", "Rollback Family",
                    "Mechanical Equipment", VersionGuid: null, TypeNames: [], Parameters: [], Issues: [], IsPartial: false));
                Assert.That(DocShadow.For(document).TryGet(1, out _), Is.True);
                var movedEpoch = SpaceWorld.Epoch(document);
                group.RollBack();
                Assert.That(changedIds, Is.Zero, "Fixture must exercise Revit's empty rollback delta.");
                Assert.That(SpaceWorld.Epoch(document), Is.GreaterThan(movedEpoch),
                    "Dropping the empty rollback event leaves the moved capture's epoch current.");
                Assert.That(DocShadow.For(document).TryGet(1, out _), Is.False,
                    "Empty rollback must invalidate DocShadow instead of serving stale cached data.");
            }
            Assert.That(Read(), Is.EqualTo(before), "The restored capture must contain the original native geometry.");
            Assert.That(document.IsModified, Is.False);

            byte[] Read() {
                using var output = new MemoryStream();
                Scene.Write(document, new SceneRequest([subject.Id.Value()], FocusOnly: true, ContextRepresentation: SceneContextRepresentation.LinkBoxes), output);
                return output.ToArray();
            }
        } finally {
            tracker.Changed -= onChanged;
            document.Close(false);
            if (Directory.Exists(directory)) Directory.Delete(directory, true);
        }
    }
}
