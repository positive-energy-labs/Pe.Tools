using Newtonsoft.Json;
using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using System.IO;

namespace Pe.Revit.Tests;

public sealed class ElementDigestDiffProofTests {
    [Test]
    public void Saved_element_digests_report_the_changed_native_id_and_view_source(UIApplication uiApplication) {
        var name = $"digest-proof-{Guid.NewGuid():N}";
        var folder = Directory.CreateDirectory(Path.Combine(SyncDigestStore.Root, name)).FullName;
        var modelPath = Path.Combine(folder, name + ".rvt");
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            _ = OpRegistry.RegisterFrom(typeof(ElementDigestOps).Assembly);
            Assert.That(OpRegistry.TryGet("revit.detail.element-digest-diff", out var op), Is.True);
            Level level;
            using (var transaction = new Transaction(doc, "Create tracked level")) {
                transaction.Start();
                level = Level.Create(doc, 42);
                transaction.Commit();
            }
            doc.SaveAs(modelPath);
            var before = doc.CollectElementVersionDigest();
            using (var transaction = new Transaction(doc, "Move tracked level")) {
                transaction.Start();
                level.Elevation += 1;
                transaction.Commit();
            }
            doc.Save();
            var after = doc.CollectElementVersionDigest();
            var beforePath = Write("before.json.gz", before);
            var afterPath = Write("after.json.gz", after);
            var result = Compare(afterPath);
            Assert.That((result.BeforeSource, result.AfterSource, result.MatchesView), Is.EqualTo((before.Source, after.Source, true)));
            Assert.That(result.Changed, Does.Contain(new ElementDigestId(level.Id.Value(), level.UniqueId)));
            var otherPath = Write("other.json.gz", after with { Source = before.Source + "-other" });
            Assert.That(Compare(otherPath).MatchesView, Is.False);

            string Write(string fileName, ElementVersionDigest digest) {
                var path = Path.Combine(folder, fileName);
                using var file = File.Create(path);
                ElementVersionDigests.Write(file, digest);
                return path;
            }

            ElementDigestDiffResult Compare(string newerPath) {
                var request = new ElementDigestDiffRequest(new(Path: beforePath), new(Path: newerPath));
                var ran = OpRunner.RunAsync(op, JsonConvert.SerializeObject(request, SdkOperations.Json),
                    SdkOperations.Wrap(op.Definition.Needs, doc), CancellationToken.None).GetAwaiter().GetResult();
                Assert.That(ran.Response, Is.InstanceOf<ElementDigestDiffResult>(), ran.Error?.ToString());
                Assert.That(ran.Touched, Is.InstanceOf<Touched.None>());
                return (ElementDigestDiffResult)ran.Response!;
            }
        } finally {
            doc.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }
}
