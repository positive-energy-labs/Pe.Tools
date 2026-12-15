using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>Linked tessellation ids leave the ledger when the link's key closes: with its last host, or on unload.</summary>
public sealed class SpaceGeometryLedgerLinksProofTests {
    [Test]
    public void UnloadReleasesLinkedIdsAndReloadCountsThemAgain(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var directory = Path.Combine(Path.GetTempPath(), "pe-ledger-unload-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        Document? host = null;
        var closed = new List<string>();
        tracker.Closed += key => closed.Add(key.Value);
        try {
            var sourcePath = CreateSource(uiApplication, directory);
            host = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            host.SaveAs(Path.Combine(directory, "host.rvt"));
            var link = Link(host, sourcePath);
            var linkType = (RevitLinkType)host.GetElement(link.GetTypeId());
            var linkKey = PeDocumentIdentity.KeyOf(link.GetLinkDocument()!).Value;
            var first = Read(host).NewlyTessellatedCount;
            Assert.That(GeometryLedger.Snapshot([linkKey]), Is.Not.Empty, "The detailed read must tessellate linked elements.");

            closed.Clear();
            linkType.Unload(null);
            Assert.That(closed, Does.Contain(linkKey), "beta.227 closes a link's key when it unloads.");
            Assert.That(GeometryLedger.Snapshot([linkKey]), Is.Empty,
                "An unloaded link's ids must leave the ledger while its host stays open.");

            linkType.Reload();
            Assert.That(PeDocumentIdentity.KeyOf(link.GetLinkDocument()!).Value, Is.EqualTo(linkKey));
            Assert.That(Read(host).NewlyTessellatedCount, Is.EqualTo(first),
                "A reloaded link is fresh native geometry; stale ids would undercount it.");

            // Reload while loaded: the host still loads this key when the old native document closes.
            closed.Clear();
            linkType.Reload();
            Assert.That(closed, Does.Contain(linkKey), "beta.227 closes a link's old lifetime when it reloads.");
            Assert.That(Read(host).NewlyTessellatedCount, Is.EqualTo(first),
                "A link reloaded in place is fresh native geometry too.");
        } finally {
            host?.Close(false);
            Directory.Delete(directory, true);
        }
    }

    [Test]
    public void HostCloseReleasesLinkedIds(UIApplication uiApplication) => CloseHosts(uiApplication, false);

    [Test]
    public void SharedLinkIdsSurviveUntilTheLastHostCloses(UIApplication uiApplication) => CloseHosts(uiApplication, true);

    private static void CloseHosts(UIApplication uiApplication, bool shared) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var directory = Path.Combine(Path.GetTempPath(), "pe-ledger-links-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var hostPath = Path.Combine(directory, "host.rvt");
        Document? host = null, other = null;
        var closed = new List<string>();
        tracker.Closed += key => closed.Add(key.Value);
        try {
            var sourcePath = CreateSource(uiApplication, directory);
            host = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            var link = Link(host, sourcePath);
            var linkKey = PeDocumentIdentity.KeyOf(link.GetLinkDocument()!).Value;
            var first = Read(host);
            Assert.That(first.NewlyTessellatedCount, Is.GreaterThan(0));
            var retained = GeometryLedger.Snapshot([linkKey]);
            Assert.That(retained, Is.Not.Empty, "The detailed read must actually tessellate linked elements.");
            Assert.That(Read(host).NewlyTessellatedCount, Is.Zero);
            // First save changes the host key after acquisition; close must still release its sources.
            host.SaveAs(hostPath);
            if (shared) {
                other = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
                Assert.That(PeDocumentIdentity.KeyOf(Link(other, sourcePath).GetLinkDocument()!).Value, Is.EqualTo(linkKey));
                // No Space read: this host still keeps the shared native source loaded.
            }
            closed.Clear();
            Assert.That(host.Close(false), Is.True);
            host = null;
            // beta.227 admits a loaded link; it closes with its last host and not before.
            Assert.That(closed.Contains(linkKey), Is.EqualTo(!shared), "A link closes with its last host only.");
            if (shared) {
                Assert.That(GeometryLedger.Snapshot([linkKey]), Is.EquivalentTo(retained),
                    "Closing one host must preserve the source held by another open host.");
                Read(other!);
                Assert.That(other!.Close(false), Is.True);
                other = null;
            }
            Assert.That(GeometryLedger.Snapshot([linkKey]), Is.Empty,
                "After the last host closes, no linked tessellation ids may survive.");
            host = uiApplication.Application.OpenDocumentFile(hostPath);
            Assert.That(Read(host).NewlyTessellatedCount, Is.GreaterThan(0));
            Assert.That(GeometryLedger.Snapshot([linkKey]), Is.Not.Empty);
        } finally {
            other?.Close(false);
            host?.Close(false);
            Directory.Delete(directory, true);
        }
    }

    internal static string CreateSource(UIApplication uiApplication, string directory) {
        var sourcePath = Path.Combine(directory, "source.rvt");
        var source = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            using (var tx = new Transaction(source, "Create linked ledger witness")) {
                tx.Start();
                using var loop = new CurveLoop();
                XYZ[] points = [XYZ.Zero, XYZ.BasisX, new(1, 1, 0), XYZ.BasisY];
                for (var i = 0; i < points.Length; i++)
                    loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
                using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
                var shape = DirectShape.CreateElement(source, new ElementId(BuiltInCategory.OST_GenericModel));
                shape.SetShape([solid]);
                tx.Commit();
            }
            source.SaveAs(sourcePath);
        } finally { source.Close(false); }
        return sourcePath;
    }

    internal static RevitLinkInstance Link(Document document, string sourcePath) {
        using var tx = new Transaction(document, "Place ledger witness link");
        tx.Start();
        using var options = new RevitLinkOptions(false);
        using var path = ModelPathUtils.ConvertUserVisiblePathToModelPath(sourcePath);
        var loaded = RevitLinkType.Create(document, path, options);
        var instance = RevitLinkInstance.Create(document, loaded.ElementId);
        tx.Commit();
        return instance;
    }

    private static GeometryCost Read(Document document) {
        using var bytes = new MemoryStream();
        var scene = Scene.Write(document, new SceneRequest(Bounds: new Aabb(-2, -2, -2, 3, 3, 3),
            ContextRepresentation: SceneContextRepresentation.Meshes), bytes);
        return scene.Evidence.GeometryCost!;
    }
}
