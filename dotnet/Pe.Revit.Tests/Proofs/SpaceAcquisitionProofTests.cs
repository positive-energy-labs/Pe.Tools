using Newtonsoft.Json;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using System.IO;
using System.Security.Cryptography;

namespace Pe.Revit.Tests;

public sealed class SpaceAcquisitionProofTests {
    [Test]
    public void CachePruneBoundsInactivePacksAndPreservesTheHeldPack() {
        using var files = new Folder();
        var group = Path.Combine(files.Root, "link");
        using var held = new LinkedGeometryStore(Path.Combine(group, "held")).Open();
        for (var i = 0; i < 140; i++) {
            var dir = Path.Combine(group, i.ToString());
            using var pack = new LinkedGeometryStore(dir).Open();
        }
        LinkedGeometryStore.Prune(files.Root);
        Assert.That(File.Exists(held.PackPath), Is.True);
        Assert.That(Directory.GetFiles(group, "*.pack", SearchOption.AllDirectories).Length,
            Is.LessThanOrEqualTo(LinkedGeometryStore.MaxPacks + 1));
        held.Dispose();
        LinkedGeometryStore.Prune(files.Root);
        Assert.That(Directory.GetFiles(group, "*.pack", SearchOption.AllDirectories).Length, Is.EqualTo(LinkedGeometryStore.MaxPacks));
    }

    [Test]
    public void MatchedSceneAndPublication(UIApplication uiApplication) {
        using var files = new Folder();
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var fixture = Environment.GetEnvironmentVariable("PE_SPACE_PROOF_FIXTURE") ?? Path.Combine(files.Root, "scene.rvt");
        var app = uiApplication.Application;
        if (!File.Exists(fixture)) {
            var source = RevitFamilyFixtureHarness.CreateProjectDocument(app);
            try {
                using var transaction = new Transaction(source, "Scene membership and coverage");
                transaction.Start();
                foreach (var x in new[] { 10000, 10002, 10004 }) {
                    using var loop = new CurveLoop();
                    var p = new[] { new XYZ(x, 0, 0), new XYZ(x + 1, 0, 0), new XYZ(x + 1, 1, 0), new XYZ(x, 1, 0) };
                    for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(p[i], p[(i + 1) % 4]));
                    using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
                    var shape = DirectShape.CreateElement(source, ((long)BuiltInCategory.OST_GenericModel).ToElementId());
                    shape.SetShape([solid]);
                    shape.ApplicationId = "Pe.Space.Acquisition";
                }
                transaction.Commit();
                source.SaveAs(fixture);
            } finally { source.Close(false); }
        }
        var doc = app.OpenDocumentFile(fixture);
        try {
            using var shapes = new FilteredElementCollector(doc).OfClass(typeof(DirectShape));
            var ids = shapes.Cast<DirectShape>().Where(s => s.ApplicationId == "Pe.Space.Acquisition")
                .Select(s => s.Id.Value()).OrderBy(id => id).ToArray();
            Assert.That(ids.Length, Is.EqualTo(3));
            using var vertices = new MemoryStream();
            var scene = Scene.Write(doc, new SceneRequest([ids[0]], 10, MaxTriangles: 24,
                ContextRepresentation: SceneContextRepresentation.Meshes), vertices);
            var payload = vertices.ToArray();
            var members = scene.Elements.Select(e => new { e.Handle.ElementId, e.Handle.UniqueId, e.Focus, e.FirstVertex, e.VertexCount }).ToArray();
            var gaps = scene.Evidence.Coverage.Select(g => new { g.SubjectUniqueId, g.Reason, g.Count }).ToArray();
            Console.WriteLine("MATCH " + JsonConvert.SerializeObject(new {
                members, gaps, hash = Hash(payload), scene.Work.NativeGeometryCalls, scene.Work.ContextGeometryCalls, scene.Completeness
            }));
            Assert.That(members.Select(m => m.ElementId), Is.EqualTo(ids.Take(2)));
            Assert.That(members.All(m => doc.GetElement(m.UniqueId).Id.Value() == m.ElementId), Is.True);
            Assert.That(gaps.Single().SubjectUniqueId, Is.EqualTo(doc.GetElement(ids[2].ToElementId()).UniqueId));
            Assert.That(gaps.Single().Reason, Is.EqualTo(CoverageReason.Deferred));
            Assert.That(payload.Length, Is.EqualTo(24 * 3 * 3 * sizeof(float)));
            VerifyPublication(scene, payload, files.Root);
            VerifyLiveIdentity(doc.GetElement(ids[0].ToElementId()), files.Root);
            using var focus = new MemoryStream();
            var second = Scene.Write(doc, new SceneRequest([ids[0]], FocusOnly: true,
                ContextRepresentation: SceneContextRepresentation.Meshes), focus);
            VerifyRetention(scene, payload, second, focus.ToArray(), Path.Combine(files.Root, "retention"));
            VerifyLockedEviction(scene, payload, Path.Combine(files.Root, "eviction"));
            VerifyReadOnlyVictim(scene, payload, Path.Combine(files.Root, "read-only"));
            using (var edit = new Transaction(doc, "Advance the tessellation epoch")) {
                edit.Start();
                ElementTransformUtils.MoveElement(doc, ids[0].ToElementId(), XYZ.BasisZ);
                edit.Commit();
            }
            using var moved = new MemoryStream();
            var changed = Scene.Write(doc, new SceneRequest([ids[0]], FocusOnly: true,
                ContextRepresentation: SceneContextRepresentation.Meshes), moved);
            var cost = changed.Evidence.GeometryCost!;
            Assert.That(cost.NewlyTessellatedCount, Is.EqualTo(1));
            Assert.That(cost.CumulativeTessellatedCount, Is.EqualTo(second.Evidence.GeometryCost!.CumulativeTessellatedCount + 1));
            Assert.That(GeometryLedger.Snapshot([changed.Evidence.DocumentKey]).Single().ElementId, Is.EqualTo(ids[0]));
        } finally { doc.Close(false); }
    }

    private static void VerifyPublication(SceneMetadata scene, byte[] payload, string root) {
        SceneArtifact Publish(string dir) {
            using var input = new MemoryStream(payload, false);
            return SpaceSceneOps.Publish(scene, input, dir);
        }
        var first = Publish(root);
        var file = Path.Combine(root, first.Id + ".bin");
        var original = File.ReadAllBytes(file);
        Assert.That(first.Id, Is.EqualTo(Hash(original)));
        Assert.That(first.Bytes, Is.EqualTo(original.Length));
        Assert.That(first.Url, Is.EqualTo($"/pe/space/scenes/{first.Id}/artifact"));
        Assert.That(BitConverter.ToInt32(original, 0), Is.EqualTo(0x31435350));
        Assert.That(original.Skip(original.Length - payload.Length), Is.EqualTo(payload));

        var broken = original.ToArray();
        broken[broken.Length - 1] ^= 1;
        File.WriteAllBytes(file, broken);
        var temp = Path.Combine(root, $"{Guid.NewGuid():N}.tmp");
        var vertices = Path.Combine(root, $"{Guid.NewGuid():N}.vertices");
        File.WriteAllBytes(temp, [1, 2]);
        File.WriteAllBytes(vertices, [3]);
        using var active = File.Create(Path.Combine(root, $"{Guid.NewGuid():N}.vertices"));
        var unrelated = Path.Combine(root, "diagnostic.bin");
        File.WriteAllBytes(unrelated, [4, 5]);
        File.SetLastWriteTimeUtc(unrelated, DateTime.UtcNow.AddDays(-2));
        for (var i = 0; i < 140; i++) {
            var path = Path.Combine(root, $"{i:x64}.bin");
            File.WriteAllBytes(path, [1]);
            File.SetLastWriteTimeUtc(path, DateTime.UtcNow.AddDays(-1));
        }
        var repaired = Publish(root);
        Assert.Multiple(() => {
            Assert.That(repaired.Id, Is.EqualTo(first.Id));
            Assert.That(Hash(File.ReadAllBytes(file)), Is.EqualTo(first.Id), "same-size corruption must be replaced");
            Assert.That(File.Exists(temp), Is.False, "abandoned scene");
            Assert.That(File.Exists(vertices), Is.False, "abandoned vertices");
            Assert.That(File.Exists(active.Name), Is.True, "a concurrent capture is still using its file");
            Assert.That(File.ReadAllBytes(unrelated), Is.EqualTo(new byte[] { 4, 5 }));
            Assert.That(Directory.GetFiles(root, "*.bin").Length, Is.EqualTo(SpaceSceneOps.MaxScenes + 1));
            for (var i = 0; i < 12; i++) {
                var dir = Path.Combine(root, $"race-{i}");
                using var start = new Barrier(8);
                var writers = Enumerable.Range(0, 8).Select(_ => Task.Factory.StartNew(() => {
                    start.SignalAndWait();
                    return Publish(dir);
                }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default)).ToArray();
                try { Task.WaitAll(writers); }
                catch (AggregateException ex) { Assert.Fail(ex.Flatten().InnerExceptions[0].ToString()); break; }
                Assert.That(writers.All(w => w.Result.Id == first.Id && w.Result.Bytes == original.Length), Is.True);
                Assert.That(Hash(File.ReadAllBytes(Directory.GetFiles(dir, "*.bin").Single())), Is.EqualTo(first.Id));
                Assert.That(Directory.GetFiles(dir, "*.tmp"), Is.Empty);
            }
        });
    }

    private static void VerifyRetention(SceneMetadata scene, byte[] payload, SceneMetadata other, byte[] otherBytes, string root) {
        using var input = new MemoryStream(payload);
        var first = SpaceSceneOps.Publish(scene, input, root);
        var file = Path.Combine(root, first.Id + ".bin");
        File.SetLastWriteTimeUtc(file, DateTime.UtcNow.AddDays(-1));
        input.Position = 0;
        Assert.That(SpaceSceneOps.Publish(scene, input, root).Id, Is.EqualTo(first.Id));

        var heavy = Path.Combine(root, $"{0:x64}.bin");
        using (var reserved = File.Create(heavy)) reserved.SetLength(SpaceSceneOps.MaxSceneBytes - first.Bytes);
        using var next = new MemoryStream(otherBytes);
        Assert.Throws<IOException>(() => SpaceSceneOps.Publish(other, next, root), "Fresh files occupy the byte budget.");
        Assert.That(Hash(File.ReadAllBytes(file)), Is.EqualTo(first.Id), "A hit renews the fetch window.");
        File.SetLastWriteTimeUtc(heavy, DateTime.UtcNow.AddDays(-1));
        next.Position = 0;
        var second = SpaceSceneOps.Publish(other, next, root);
        Assert.That(File.Exists(heavy), Is.False);
        Assert.That(Hash(File.ReadAllBytes(file)), Is.EqualTo(first.Id));
        Assert.That(Hash(File.ReadAllBytes(Path.Combine(root, second.Id + ".bin"))), Is.EqualTo(second.Id));
        Assert.That(Directory.GetFiles(root, "*.tmp"), Is.Empty);
    }

    // A reader that opens an expired scene without delete sharing (Python open(path, "rb")) must not abort an
    // unrelated publish. The held victim keeps its slot; a removable one is evicted; fresh files survive.
    internal static void VerifyLockedEviction(SceneMetadata scene, byte[] payload, string root, Func<string, IDisposable>? hold = null) {
        hold ??= path => new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        Directory.CreateDirectory(root);
        string Write(int i, double ageDays) {
            var path = Path.Combine(root, $"{i:x64}.bin");
            File.WriteAllBytes(path, [(byte)i, 1, 2]);
            File.SetLastWriteTimeUtc(path, DateTime.UtcNow.AddDays(-ageDays));
            return path;
        }
        SceneArtifact Publish(byte salt) {
            var bytes = payload.ToArray();
            bytes[0] ^= salt;
            using var input = new MemoryStream(bytes, false);
            return SpaceSceneOps.Publish(scene, input, root);
        }
        string[] Scenes() => Directory.GetFiles(root, "*.bin").Select(Path.GetFileName).OrderBy(n => n).ToArray()!;
        var locked = Write(1, 3);
        var removable = Write(2, 2);
        var fresh = Enumerable.Range(3, SpaceSceneOps.MaxScenes - 2).Select(i => Write(i, 0)).ToArray();
        var unrelated = Path.Combine(root, "diagnostic.bin");
        File.WriteAllBytes(unrelated, [7]);
        File.SetLastWriteTimeUtc(unrelated, DateTime.UtcNow.AddDays(-9));
        using (hold(locked)) {
            var published = Publish(1);
            var names = Scenes();
            Assert.Multiple(() => {
                Assert.That(File.Exists(locked), Is.True, "a held victim is skipped, not deleted");
                Assert.That(File.Exists(removable), Is.False, "the removable expired victim makes room");
                Assert.That(fresh.All(File.Exists), Is.True, "fresh files survive");
                Assert.That(File.Exists(unrelated), Is.True, "unrelated names are never evicted");
                Assert.That(Hash(File.ReadAllBytes(Path.Combine(root, published.Id + ".bin"))), Is.EqualTo(published.Id));
                Assert.That(names.Count(n => n != "diagnostic.bin"), Is.EqualTo(SpaceSceneOps.MaxScenes), "the held victim still counts");
            });
            var refused = Assert.Throws<IOException>(() => Publish(2), "only held and fresh victims remain");
            Assert.That(refused!.Message, Does.Contain("fill the disk cache"));
            Assert.That(Scenes(), Is.EqualTo(names), "the refusal left every scene in place: nothing evictable remained");
            Assert.That(Directory.GetFiles(root, "*.tmp"), Is.Empty);
        }
        Assert.That(Publish(2).Id, Is.Not.Empty, "the released victim is evicted on the next publish");
        Assert.That(File.Exists(locked), Is.False);
    }

    // A victim that cannot be deleted for any reason other than a pending delete surfaces its own error, not a retry hint.
    internal static void VerifyReadOnlyVictim(SceneMetadata scene, byte[] payload, string root) {
        Directory.CreateDirectory(root);
        var stuck = Path.Combine(root, $"{1:x64}.bin");
        File.WriteAllBytes(stuck, [1, 2, 3]);
        File.SetLastWriteTimeUtc(stuck, DateTime.UtcNow.AddDays(-3));
        File.SetAttributes(stuck, FileAttributes.ReadOnly);
        for (var i = 2; i <= SpaceSceneOps.MaxScenes; i++) File.WriteAllBytes(Path.Combine(root, $"{i:x64}.bin"), [(byte)i]);
        var before = Directory.GetFiles(root, "*.bin").OrderBy(n => n).ToArray();
        try {
            var bytes = payload.ToArray();
            bytes[0] ^= 3;
            using var input = new MemoryStream(bytes, false);
            Assert.Throws<UnauthorizedAccessException>(() => SpaceSceneOps.Publish(scene, input, root), "the access error surfaces");
            Assert.That(Directory.GetFiles(root, "*.bin").OrderBy(n => n).ToArray(), Is.EqualTo(before), "no scene removed or published");
            Assert.That(Directory.GetFiles(root, "*.tmp"), Is.Empty);
        } finally { File.SetAttributes(stuck, FileAttributes.Normal); }
    }

    private static void VerifyLiveIdentity(Element element, string root) {
        var rows = new List<PrimRow>();
        var mesh = new List<Tri>();
        var read = new GeometryRead();
        Ingest.Element(element, 0, 0, mesh, Transform.Identity, rows, read, false);
        var subject = element.UniqueId;
        var capture = new LinkedGeometryStore.Geometry(rows.Select(row => row with { ElementId = -1 }).ToArray(), mesh.ToArray(),
            read.Finish(new Pe.Shared.RevitData.Space.Placement(PeDocumentIdentity.KeyOf(element.Document).Value, null),
                subject, rows.Count));
        var dir = Path.Combine(root, "identity");
        using var store = new LinkedGeometryStore(dir);
        store.Read(subject + "/mesh", () => capture);
        var before = File.ReadAllBytes(store.PackPath);
        using (store.Open(_ => capture with { Rows = rows.ToArray() })) {
            var served = store.Read(element, false, () => throw new InvalidOperationException("Expected a witnessed disk hit"));
            Assert.That((store.Stats.Sampled, store.Stats.Hits, store.Stats.Discarded), Is.EqualTo((1, 1, false)));
            Assert.That(served.Rows.Single().ElementId, Is.EqualTo(element.Id.Value()));
            Assert.That(served.Rows.Single().UniqueId, Is.EqualTo(subject));
        }
        Assert.That(File.ReadAllBytes(store.PackPath), Is.EqualTo(before));

        var lifetime = LinkedGeometryStore.OpenLifetime.Of(element.Document);
        Assert.That(lifetime, Is.Not.Null);
        LinkedGeometryStore Generation(int i) => new(Path.Combine(root, $"generation-{i}")) { Lifetime = lifetime };
        LinkedGeometryStore.Witnessed.Clear();
        for (var i = 0; i <= LinkedGeometryStore.MaxPacks; i++) {
            using var generation = Generation(i).Open(_ => capture);
            generation.Read(subject, () => capture);
        }
        Assert.That(LinkedGeometryStore.Witnessed.Count, Is.EqualTo(LinkedGeometryStore.MaxPacks));
        using var forgotten = Generation(0).Open(_ => capture);
        Assert.That(forgotten.Stats.Sampled, Is.EqualTo(1), "Eviction requires a new sample before reuse.");
    }

    [Test]
    public void DegenerateRunBoundsAreRefused() {
        var run = new SceneRun([0, 0, 0], [0, 0, 4], SceneRunShape.Round, null, null, 1, [1, 0, 0]);
        Assert.That(Oriented.Bounds(run).MaxZ, Is.EqualTo(4));
        Assert.Multiple(() => {
            Assert.Throws<ArgumentException>(() => Oriented.Bounds(run with { End = run.Start }));
            Assert.Throws<ArgumentException>(() => Oriented.Bounds(run with { CrossSectionXAxis = [0, 0, 1] }));
        });
    }

    private static string Hash(byte[] bytes) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    private sealed class Folder : IDisposable {
        public string Root { get; } = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), $"pe-publish-{Guid.NewGuid():N}")).FullName;
        public void Dispose() => Directory.Delete(this.Root, true);
    }
}
