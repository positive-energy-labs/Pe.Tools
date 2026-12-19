using System.IO;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Native R25 proofs for Finding #2 (owner-preland-2):
///     obstacles in categories formerly dropped by the picture-only <c>Plan</c> default
///     (<c>OST_Mass</c>, <c>OST_Planting</c>, 3D <c>ImportInstance</c>) are captured by
///     <see cref="Scene.Capture" /> in agreement with <see cref="SpaceWorld.Prepare" />,
///     and strict <see cref="SpaceReplay" /> clearance over the staged snapshot never certifies
///     <see cref="SweepClearanceVerdict.FullClear" />.
/// </summary>
public sealed class SpacePictureExclusionProofTests {
    [Test]
    public void MassAndPlantingCorridorObstaclesCapturedBySceneMatchSpaceWorldAndBlockClearance(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-preland2-mass-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            DirectShape mass, planting;
            using (var tx = new Transaction(doc, "Create Mass and Planting corridor obstacles")) {
                tx.Start();
                mass = SolidInCategory(doc, BuiltInCategory.OST_Mass, 30009, 4, 4, 2, 2, 2);
                planting = SolidInCategory(doc, BuiltInCategory.OST_Planting, 30014, 4, 4, 2, 2, 2);
                tx.Commit();
            }

            var corridor = new Aabb(30000, 0, 0, 30020, 10, 10);
            var world = SpaceWorld.Prepare(doc, corridor, curves: false);
            var worldIds = world.Partitions[0].Prims.Select(p => p.ElementId).Distinct().ToHashSet();
            Assert.That(worldIds, Does.Contain(mass.Id.Value()), "SpaceWorld.Prepare must include OST_Mass.");
            Assert.That(worldIds, Does.Contain(planting.Id.Value()), "SpaceWorld.Prepare must include OST_Planting.");

            var (snapshot, chunks) = CaptureAndReadStaged(doc, corridor);
            var sceneElements = snapshot.Sources[0].Elements.ToDictionary(e => e.SubjectUniqueId, StringComparer.Ordinal);
            Assert.That(sceneElements, Does.ContainKey(mass.UniqueId),
                "Scene.Capture must include OST_Mass obstacle matching SpaceWorld.Prepare.");
            Assert.That(sceneElements, Does.ContainKey(planting.UniqueId),
                "Scene.Capture must include OST_Planting obstacle matching SpaceWorld.Prepare.");
            Assert.That(sceneElements[mass.UniqueId].Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));
            Assert.That(sceneElements[planting.UniqueId].Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));

            var clearance = SpaceReplay.Execute(
                new SpaceReplayRequest(
                    SpaceReplayProtocol.SchemaVersion,
                    snapshot,
                    new SpaceReplayQuestion(
                        SpaceReplayQuestionKind.Clearance,
                        Clearance: new SweepClearanceRequest(
                            Polyline: [[30002, 5, 5], [30018, 5, 5]],
                            WidthFt: 1,
                            HeightFt: 1,
                            ClearanceFt: 0.25))),
                chunks);
            Assert.That(clearance.Status, Is.EqualTo(SpaceReplayStatus.Answered));
            Assert.That(clearance.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked),
                "Strict clearance over a corridor blocked by Mass/Planting must be FullBlocked, never FullClear.");
            Assert.That(clearance.Clearance.Obstructions.Select(o => o.Subject.SubjectUniqueId),
                Does.Contain(mass.UniqueId).And.Contain(planting.UniqueId));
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
    public void Imported3dMeshCorridorObstacleCapturedBySceneMatchesSpaceWorldAndBlocksClearance(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-preland2-cad-" + Guid.NewGuid().ToString("N"));
        var dxfPath = Path.Combine(stagingRoot, "corridor-blocker.dxf");
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            File.WriteAllText(dxfPath, Build3dFaceQuadDxf(31009, 4, 4, 31011, 6, 6));
            ElementId importedId;
            using (var tx = new Transaction(doc, "Import 3D CAD corridor obstacle")) {
                tx.Start();
                var view = new FilteredElementCollector(doc).OfClass(typeof(ViewPlan)).Cast<ViewPlan>().First(v => !v.IsTemplate);
                using var options = new DWGImportOptions {
                    ThisViewOnly = false,
                    Unit = ImportUnit.Foot,
                    Placement = ImportPlacement.Origin
                };
                Assert.That(doc.Import(dxfPath, options, view, out importedId), Is.True);
                tx.Commit();
            }
            var imported = doc.GetElement(importedId)!;

            var corridor = new Aabb(31000, 0, 0, 31020, 10, 10);
            var world = SpaceWorld.Prepare(doc, corridor, curves: false);
            var worldHasImport = world.Partitions[0].Prims.Any(p => p.ElementId == importedId.Value());
            Assert.That(worldHasImport, Is.True, "Fixture precondition: SpaceWorld.Prepare must include the 3D ImportInstance mesh.");

            var (snapshot, chunks) = CaptureAndReadStaged(doc, corridor);
            var sceneImport = snapshot.Sources[0].Elements.FirstOrDefault(e => e.SubjectUniqueId == imported.UniqueId);
            Assert.That(sceneImport, Is.Not.Null,
                "Scene.Capture must capture the 3D ImportInstance obstacle matching SpaceWorld.Prepare.");
            Assert.That(sceneImport!.Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));

            var clearance = SpaceReplay.Execute(
                new SpaceReplayRequest(
                    SpaceReplayProtocol.SchemaVersion,
                    snapshot,
                    new SpaceReplayQuestion(
                        SpaceReplayQuestionKind.Clearance,
                        Clearance: new SweepClearanceRequest(
                            Polyline: [[31002, 5, 5], [31018, 5, 5]],
                            WidthFt: 1,
                            HeightFt: 1,
                            ClearanceFt: 0.25))),
                chunks);
            Assert.That(clearance.Status, Is.EqualTo(SpaceReplayStatus.Answered));
            Assert.That(clearance.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked),
                "Strict clearance over a corridor blocked by a 3D ImportInstance must be FullBlocked, never FullClear.");
            Assert.That(clearance.Clearance.Obstructions.Select(o => o.Subject.SubjectUniqueId),
                Does.Contain(imported.UniqueId));
        } finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    private static (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks) CaptureAndReadStaged(
        Document doc,
        Aabb corridor
    ) {
        using var staging = SpaceStaging.Begin();
        _ = Scene.Capture(doc, new SceneRequest(Bounds: corridor, ContextRepresentation: SceneContextRepresentation.Meshes), staging: staging);
        var receipt = staging.Complete();
        Assert.That(receipt?.Snapshot, Is.Not.Null, "Meshes capture must stage snapshot.json.");
        var snapshot = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(
            File.ReadAllText(Path.Combine(staging.Folder, "snapshot.json")),
            SpaceReplayProtocol.CreateJsonSettings())!;
        var chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        foreach (var chunk in receipt!.Chunks) {
            var path = Path.Combine(staging.Folder, "chunks", chunk.Sha256 + ".pesg");
            chunks[chunk.Sha256] = File.ReadAllBytes(path);
        }
        return (snapshot, chunks);
    }

    private static DirectShape SolidInCategory(
        Document doc,
        BuiltInCategory category,
        double x,
        double y,
        double z,
        double dx,
        double dy,
        double dz
    ) {
        var points = new[] {
            new XYZ(x, y, z),
            new XYZ(x + dx, y, z),
            new XYZ(x + dx, y + dy, z),
            new XYZ(x, y + dy, z)
        };
        using var loop = new CurveLoop();
        for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % 4]));
        var shape = DirectShape.CreateElement(doc, new ElementId(category));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, dz);
        shape.SetShape([solid]);
        return shape;
    }

    private static string Build3dFaceQuadDxf(double x0, double y0, double z0, double x1, double y1, double z1) {
        static string Face(double ax, double ay, double az, double bx, double by, double bz, double cx, double cy, double cz, double dx, double dy, double dz) =>
            $"0\n3DFACE\n8\n0\n10\n{ax}\n20\n{ay}\n30\n{az}\n11\n{bx}\n21\n{by}\n31\n{bz}\n12\n{cx}\n22\n{cy}\n32\n{cz}\n13\n{dx}\n23\n{dy}\n33\n{dz}\n";
        return "0\nSECTION\n2\nENTITIES\n"
            + Face(x0, y0, z0, x0, y1, z0, x0, y1, z1, x0, y0, z1)
            + Face(x1, y0, z0, x1, y1, z0, x1, y1, z1, x1, y0, z1)
            + Face(x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1)
            + Face(x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1)
            + Face(x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0)
            + Face(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1)
            + "0\nENDSEC\n0\nEOF\n";
    }
}
