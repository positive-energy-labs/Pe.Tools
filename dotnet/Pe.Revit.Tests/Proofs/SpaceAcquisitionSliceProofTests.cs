using System.IO;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Native proofs for unified single-pass scene acquisition & projection (<see cref="SceneProjector" />),
///     single-owner <see cref="SpaceAcquisitionStore" /> warm reuse, per-source basis validation,
///     whole-element straddler acquisition (retiring <c>CroppedPictures</c>), and open-transaction bypass.
/// </summary>
public sealed class SpaceAcquisitionSliceProofTests {
    [Test]
    public void SinglePassSceneValidatesBasisOnceAndWarmRepeatReusesZeroNativeGeometryCalls(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create single-pass scene cubes")) {
                tx.Start();
                focus = Box(doc, 20000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 12; i++) Box(doc, 20000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            var request = new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes);

            using var coldBytes = new MemoryStream();
            var cold = Scene.Write(doc, request, coldBytes);
            Assert.That(cold.Completeness.Complete, Is.True);
            Assert.That(cold.Elements, Has.Count.EqualTo(13));
            Assert.That(cold.Work.BasisValidations, Is.EqualTo(1), "One basis validation per source document, never per element.");
            Assert.That(cold.Work.SessionHits, Is.Zero);
            Assert.That(cold.Work.NativeGeometryCalls, Is.GreaterThan(0));

            using var warmBytes = new MemoryStream();
            var warm = Scene.Write(doc, request, warmBytes);
            Assert.That(warm.Completeness.Complete, Is.True);
            Assert.That(warm.Elements, Has.Count.EqualTo(13));
            Assert.That(warm.Work.SessionHits, Is.EqualTo(13), "Warm repeat serves every element from SpaceAcquisitionStore.");
            Assert.That(warm.Work.NativeGeometryCalls, Is.Zero, "Warm repeat spends zero native geometry calls.");
            Assert.That(warmBytes.ToArray(), Is.EqualTo(coldBytes.ToArray()), "Cold and warm PSC1 vertex streams are byte-identical.");
        } finally {
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void StraddlerAndInteriorAcquireWholeIntoSingleStoreAndReplayOffline(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-w2-straddler-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            DirectShape straddler;
            DirectShape interior;
            using (var tx = new Transaction(doc, "Create straddler and interior elements")) {
                tx.Start();
                straddler = Box(doc, 39995, 0, 0, 8, 1, 1);
                interior = Box(doc, 40005, 0, 0, 2, 1, 1);
                tx.Commit();
            }

            var bounds = new Aabb(40000, -2, -2, 40010, 4, 4);
            var request = new SceneRequest(
                ElementIds: null,
                ContextPaddingFt: 5,
                MaxTriangles: 100000,
                Bounds: bounds,
                ContextRepresentation: SceneContextRepresentation.Meshes);

            using var sceneBytes = new MemoryStream();
            using var staging = SpaceStaging.Begin();
            var meta = Scene.Write(doc, request, sceneBytes, staging: staging);
            var receipt = staging.Complete();

            Assert.That(meta.Completeness.Complete, Is.True);
            Assert.That(meta.Elements.Select(e => e.Handle.ElementId),
                Is.EquivalentTo(new[] { straddler.Id.Value(), interior.Id.Value() }));
            Assert.That(receipt?.Snapshot, Is.Not.Null, "Completed bounds scene must stage snapshot.json.");

            var snapshot = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(
                File.ReadAllText(Path.Combine(staging.Folder, "snapshot.json")), SpaceReplayProtocol.CreateJsonSettings())!;
            var hostElements = snapshot.Sources[0].Elements;
            var straddlerRef = hostElements.Single(e => e.SubjectUniqueId == straddler.UniqueId);
            var interiorRef = hostElements.Single(e => e.SubjectUniqueId == interior.UniqueId);
            Assert.That(straddlerRef.Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));
            Assert.That(straddlerRef.ChunkSha256, Is.Not.Null);
            Assert.That(interiorRef.Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));
            Assert.That(interiorRef.ChunkSha256, Is.Not.Null);

            // Repeat reuses both whole source-local captures from SpaceAcquisitionStore with zero native calls.
            using var warmBytes = new MemoryStream();
            var warm = Scene.Write(doc, request, warmBytes);
            Assert.That(warm.Work.SessionHits, Is.EqualTo(2));
            Assert.That(warm.Work.NativeGeometryCalls, Is.Zero);
            Assert.That(warmBytes.ToArray(), Is.EqualTo(sceneBytes.ToArray()));
        } finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void OpenTransactionBypassesSessionStoreAndStagesNoReplaySnapshot(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-w2-open-tx-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create open-tx elements")) {
                tx.Start();
                focus = Box(doc, 50000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 4; i++) Box(doc, 50000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            var request = new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes);
            using var open = new Transaction(doc, "Hold the document modifiable");
            open.Start();
            Assert.That(doc.IsModifiable, Is.True);
            using var bytes = new MemoryStream();
            using var staging = SpaceStaging.Begin();
            var result = Scene.Write(doc, request, bytes, staging: staging);
            var receipt = staging.Complete();
            open.RollBack();

            Assert.That(result.Elements, Has.Count.EqualTo(5));
            Assert.That(result.Work.SessionHits, Is.Zero, "Open transaction must bypass SpaceAcquisitionStore.");
            Assert.That(receipt?.Snapshot, Is.Null, "Uncommitted transaction must never stage a replayable snapshot.");
        } finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    private static DirectShape Box(Document doc, double x, double y, double z, double dx, double dy, double dz) {
        var points = new[] {
            new XYZ(x, y, z),
            new XYZ(x + dx, y, z),
            new XYZ(x + dx, y + dy, z),
            new XYZ(x, y + dy, z)
        };
        using var loop = new CurveLoop();
        for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % 4]));
        var shape = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, dz);
        shape.SetShape([solid]);
        return shape;
    }
}
