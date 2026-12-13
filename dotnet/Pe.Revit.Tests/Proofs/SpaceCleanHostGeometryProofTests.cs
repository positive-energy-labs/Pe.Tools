using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>Saved host geometry can be reused only within a clean native document open lifetime.</summary>
public sealed class SpaceCleanHostGeometryProofTests {
    [Test]
    public void SavedHostReusesDiskGeometryButDirtyTransactionSavedVersionAndReopenStayFresh(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        Document? document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var directory = Path.Combine(Path.GetTempPath(), "pe-clean-host-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var path = Path.Combine(directory, "host.rvt");
        try {
            DirectShape subject;
            using (var transaction = new Transaction(document, "Create host cache proof geometry")) {
                transaction.Start();
                subject = Cube(document);
                transaction.Commit();
            }
            document.SaveAs(path);
            Assert.That(document.IsModified, Is.False, "Fixture must be saved and clean before reuse.");
            var generation = SpaceWorld.HostGeneration(document);
            Assert.That(generation, Is.Not.Null, "SDK native open identity is required for host reuse.");
            using (var firstStore = LinkedGeometryStore.ForHost(document, generation!))
                Assert.That(firstStore, Is.Not.Null, "A saved clean host is eligible.");

            var first = ReadScene(document, subject.Id);
            Assert.That(first.Length, Is.GreaterThan(0));
            SpaceWorld.Prepare(document);
            using (var cached = LinkedGeometryStore.ForHost(document, generation!)) {
                Assert.That(cached, Is.Not.Null);
                var geometry = cached!.Read(subject.UniqueId + "/curves",
                    () => throw new InvalidOperationException("Verb preparation must have populated the shared geometry store."), subject.Id.Value());
                Assert.That(geometry.Triangles.Length, Is.EqualTo(12));
            }
            Assert.That(ReadScene(document, subject.Id), Is.EqualTo(first), "Repeated clean host scopes preserve exact geometry bytes.");
            Assert.That(SpaceWorld.HostGeneration(document), Is.EqualTo(generation), "Verb preparation must not alter host generation.");

            // Hold generation fixed so this probe isolates the loaded version component of the store identity.
            var versionGeneration = generation! with { Epoch = -1 };
            var captures = 0;
            LinkedGeometryStore.Geometry Capture() {
                captures++;
                var triangles = new List<Tri>();
                var rows = new List<PrimRow>();
                Ingest.Element(subject, 0, 0, triangles, Transform.Identity, rows, new GeometryRead(), false);
                return new LinkedGeometryStore.Geometry(rows.ToArray(), triangles.ToArray(), new Acquisition(new Pe.Shared.RevitData.Space.Placement(PeDocumentIdentity.KeyOf(document).Value, null), subject.UniqueId, AcquisitionOutcome.Acquired, AcquisitionReason.None));
            }
            using (var versionStore = LinkedGeometryStore.ForHost(document, versionGeneration))
                versionStore!.Read("version-proof", Capture, subject.Id.Value());
            using var originalVersion = Document.GetDocumentVersion(document);

            using (var transaction = new Transaction(document, "Host cache cannot reuse inside transaction")) {
                transaction.Start();
                Assert.That(document.IsModifiable, Is.True);
                using var unavailable = LinkedGeometryStore.ForHost(document, generation!);
                Assert.That(unavailable, Is.Null, "An active transaction disables host reuse even before its first edit.");
                transaction.RollBack();
            }
            using (var transaction = new Transaction(document, "Move saved host proof geometry")) {
                transaction.Start();
                ElementTransformUtils.MoveElement(document, subject.Id, new XYZ(10, 0, 0));
                transaction.Commit();
            }
            Assert.That(document.IsModified, Is.True);
            using (var unavailable = LinkedGeometryStore.ForHost(document, generation!))
                Assert.That(unavailable, Is.Null, "Unsaved host edits must use current native geometry.");
            Assert.That(SpaceWorld.HostGeneration(document), Is.Not.EqualTo(generation), "A committed edit advances the host epoch.");
            var dirty = ReadScene(document, subject.Id);
            Assert.That(dirty, Is.Not.EqualTo(first));
            using var dirtyVertices = new MemoryStream();
            var dirtyScene = Scene.Write(document, new SceneRequest([subject.Id.Value()], FocusOnly: true, ContextRepresentation: SceneContextRepresentation.LinkBoxes), dirtyVertices);
            Assert.That(dirtyScene.Elements.Min(row => row.Bounds.MinX), Is.EqualTo(10).Within(1e-6),
                "The dirty host scene must reflect the current moved body, not saved disk rows.");

            document.Save();
            Assert.That(document.IsModified, Is.False);
            using var changedVersion = Document.GetDocumentVersion(document);
            Assert.That((changedVersion.VersionGUID, changedVersion.NumberOfSaves),
                Is.Not.EqualTo((originalVersion.VersionGUID, originalVersion.NumberOfSaves)));
            using (var versionStore = LinkedGeometryStore.ForHost(document, versionGeneration)) {
                Assert.That(versionStore, Is.Not.Null);
                var changed = versionStore!.Read("version-proof", Capture, subject.Id.Value());
                Assert.That(changed.Rows.Min(row => row.Box.MinX), Is.EqualTo(10).Within(1e-6));
            }
            Assert.That(captures, Is.EqualTo(2), "A changed saved version cannot reuse old rows even with the same generation.");
            Assert.That(ReadScene(document, subject.Id), Is.EqualTo(dirty), "Saving cannot restore old cached geometry.");

            var beforeClose = SpaceWorld.HostGeneration(document)!;
            Assert.That(beforeClose.Lifetime.Key, Is.EqualTo(PeDocumentIdentity.KeyOf(document)), "The generation names the document by its SDK key.");
            SpaceWorld.Prepare(document);
            string closedDirectory;
            using (var closing = LinkedGeometryStore.ForHost(document, beforeClose)) closedDirectory = closing!.SegmentDirectory;
            Assert.That(Directory.GetFiles(closedDirectory, "*.pseg"), Is.Not.Empty, "Verb preparation wrote host geometry.");
            document.Close(false);
            document = null;
            Assert.That(Directory.Exists(closedDirectory), Is.False, "Closing the document deletes that open's host packs.");
            document = uiApplication.Application.OpenDocumentFile(path);
            var reopened = SpaceWorld.HostGeneration(document)!;
            Assert.That(reopened.Lifetime.Key, Is.EqualTo(beforeClose.Lifetime.Key), "The SDK key survives the reopen.");
            Assert.That(reopened.Lifetime.Fence, Is.Not.EqualTo(beforeClose.Lifetime.Fence), "A reopen mints a new fence.");
            using (var fresh = LinkedGeometryStore.ForHost(document, reopened))
                Assert.That(fresh!.SegmentDirectory, Is.Not.EqualTo(closedDirectory), "A reopen never reads the old open's pack.");
        } finally {
            document?.Close(false);
            if (Directory.Exists(directory)) Directory.Delete(directory, true);
        }
    }

    private static byte[] ReadScene(Document document, ElementId element) {
        // Scene.Write's stream is only float32 vertices; SpatialEvidence/timing metadata is returned separately.
        using var output = new MemoryStream();
        Scene.Write(document, new SceneRequest([element.Value()], FocusOnly: true, ContextRepresentation: SceneContextRepresentation.LinkBoxes), output);
        return output.ToArray();
    }

    private static DirectShape Cube(Document document) {
        using var loop = new CurveLoop();
        var points = new[] { XYZ.Zero, XYZ.BasisX, new XYZ(1, 1, 0), XYZ.BasisY };
        for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
        using var body = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
        var shape = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
        shape.SetShape([body]);
        return shape;
    }
}
