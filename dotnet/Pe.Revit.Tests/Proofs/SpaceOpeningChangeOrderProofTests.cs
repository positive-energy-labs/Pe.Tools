using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Families;
using Pe.Shared.RevitData.Space;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>
///     The per-opening change order (<see cref="Pe.Revit.Documents.DocumentChanges" />) on the production tracker wiring: a Space basis names
///     one opening at one point in its edit order, and per-opening cache state follows the opening, never a key string.
/// </summary>
public sealed class SpaceOpeningChangeOrderProofTests {
    private const string StoreSwitch = "PE_DISABLE_FAMILY_SNAPSHOT_STORE";

    /// <summary>A reopen keeps the exact key and, with no edit, the same content, so only the basis value can
    ///     tell the openings apart. Under a per-key counter both openings read epoch 0 and the old evidence passed.</summary>
    [Test]
    public void SpaceReopenNeverMatchesAnEarlierOpeningsBasis(UIApplication uiApplication) {
        using var tracker = Wired(uiApplication);
        WithSavedShape(uiApplication, (path, _) => {
            var at = new XYZ(0.5, 0.5, 5);
            var first = uiApplication.Application.OpenDocumentFile(path);
            string key;
            SpatialEvidence evidence;
            try {
                key = PeDocumentIdentity.KeyOf(first).Value;
                evidence = Verbs.Probe(first, at).Evidence;
                Assert.DoesNotThrow(() => evidence.RequireBasis(key, SpaceWorld.Epoch(first)), "Control: the evidence matches its own opening.");
            } finally { first.Close(false); }

            var second = uiApplication.Application.OpenDocumentFile(path);
            try {
                Assert.That(PeDocumentIdentity.KeyOf(second).Value, Is.EqualTo(key), "Fixture must reopen under the exact same key.");
                Assert.That(SpaceWorld.Epoch(second), Is.Not.EqualTo(evidence.Revision));
                Assert.Throws<InvalidOperationException>(() => evidence.RequireBasis(key, SpaceWorld.Epoch(second)),
                    "The closed opening's evidence authorized a read in the reopened document.");
                Assert.DoesNotThrow(() => Verbs.Probe(second, at).Evidence.RequireBasis(key, SpaceWorld.Epoch(second)),
                    "Control: a fresh read in the reopened document matches.");
            } finally { second.Close(false); }
        });
    }

    [Test]
    public void SpaceDeleteThenEarlierEvidenceIsRejected(UIApplication uiApplication) {
        using var tracker = Wired(uiApplication);
        WithSavedShape(uiApplication, (path, shapeId) => {
            var document = uiApplication.Application.OpenDocumentFile(path);
            try {
                var key = PeDocumentIdentity.KeyOf(document).Value;
                var at = new XYZ(0.5, 0.5, 5);
                var before = Verbs.Probe(document, at);
                Assert.That(before.Floor?.Handle.ElementId, Is.EqualTo(shapeId), "Fixture must see the shape under the probe.");
                using (var transaction = new Transaction(document, "Delete the probed shape")) {
                    transaction.Start();
                    _ = document.Delete(shapeId.ToElementId());
                    transaction.Commit();
                }
                Assert.Throws<InvalidOperationException>(() => before.Evidence.RequireBasis(key, SpaceWorld.Epoch(document)),
                    "Evidence read before the delete authorized a read after it.");
                var after = Verbs.Probe(document, at);
                Assert.That(after.Floor, Is.Null, "Control: a fresh read no longer sees the deleted shape.");
                Assert.DoesNotThrow(() => after.Evidence.RequireBasis(key, SpaceWorld.Epoch(document)));
            } finally { document.Close(false); }
        });
    }

    /// <summary>A Save As onto a key that still holds another document's shadow: the moved shadow must survive and the
    ///     earlier document's must not be served. A key map with a TryAdd move did both wrong.</summary>
    [Test]
    public void DocShadowSaveAsOntoAnOccupiedKeyKeepsItsOwnState(UIApplication uiApplication) {
        var prior = Environment.GetEnvironmentVariable(StoreSwitch);
        Environment.SetEnvironmentVariable(StoreSwitch, "1");
        var directory = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "pe-rekey-collision-" + Guid.NewGuid().ToString("N"))).FullName;
        var path = Path.Combine(directory, "shared.rvt");
        try {
            // An earlier document leaves state under the destination key while no change order is wired to see it close.
            var earlier = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            string earlierKey;
            try {
                earlier.SaveAs(path);
                earlierKey = PeDocumentIdentity.KeyOf(earlier).Value;
                DocShadow.For(earlier).Store(Record(7));
            } finally { earlier.Close(false); }

            using var tracker = Wired(uiApplication);
            var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            try {
                DocShadow.For(document).Store(Record(1));
                document.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true });
                Assert.That(PeDocumentIdentity.KeyOf(document).Value, Is.EqualTo(earlierKey), "Fixture must collide on the exact key.");
                Assert.Multiple(() => {
                    Assert.That(DocShadow.For(document).TryGet(1, out _), Is.True, "Save As dropped the open document's own shadow.");
                    Assert.That(DocShadow.For(document).TryGet(7, out _), Is.False, "Save As served the earlier document's shadow.");
                });
            } finally { document.Close(false); }
        } finally {
            Environment.SetEnvironmentVariable(StoreSwitch, prior);
            Directory.Delete(directory, true);
        }
    }

    /// <summary>Two different documents never share a basis value or a shadow, whatever their keys spell.</summary>
    [Test]
    public void SpaceTwoOpeningsNeverShareABasisOrAShadow(UIApplication uiApplication) {
        using var tracker = Wired(uiApplication);
        var a = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var b = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            Assert.That(PeDocumentIdentity.KeyOf(a).Value, Is.Not.EqualTo(PeDocumentIdentity.KeyOf(b).Value));
            Assert.That(SpaceWorld.Epoch(a), Is.Not.EqualTo(SpaceWorld.Epoch(b)));
            DocShadow.For(a).Store(Record(3));
            Assert.That(DocShadow.For(b).TryGet(3, out _), Is.False);
            Assert.That(DocShadow.For(a).TryGet(3, out _), Is.True, "Control: the shadow stays with its own opening.");
        } finally {
            a.Close(false);
            b.Close(false);
        }
    }

    /// <summary>The production composition: the global filter and DocShadow (DocumentCacheMaintenance), then Space.</summary>
    private static DocumentTracker Wired(UIApplication uiApplication) {
        var tracker = new DocumentTracker(uiApplication);
        DocumentCacheMaintenance.Wire(tracker);
        SpaceWorld.Wire(tracker);
        return tracker;
    }

    /// <summary>Saves a closed project with one 1 ft box at the origin, then hands its path and the box's id over.</summary>
    private static void WithSavedShape(UIApplication uiApplication, Action<string, long> body) {
        var directory = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "pe-change-order-" + Guid.NewGuid().ToString("N"))).FullName;
        var path = Path.Combine(directory, "host.rvt");
        try {
            var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            long shapeId;
            try {
                using (var transaction = new Transaction(document, "Create the probed shape")) {
                    transaction.Start();
                    using var loop = new CurveLoop();
                    var points = new[] { XYZ.Zero, XYZ.BasisX, new XYZ(1, 1, 0), XYZ.BasisY };
                    for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
                    using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
                    var shape = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
                    shape.SetShape([solid]);
                    shapeId = shape.Id.Value();
                    transaction.Commit();
                }
                document.SaveAs(path);
            } finally { document.Close(false); }
            body(path, shapeId);
        } finally {
            Directory.Delete(directory, true);
        }
    }

    private static FamilySnapshotRecord Record(long familyId) => new(familyId, $"unique-{familyId}", $"Family {familyId}",
        "Mechanical Equipment", VersionGuid: null, TypeNames: [], Parameters: [], Issues: [], IsPartial: false);
}
