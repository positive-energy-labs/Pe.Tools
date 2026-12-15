using System.IO;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Process-wide pack retention over more than two full turnovers on real pack files (SCT-27, SCT-28): the witness and
///     host pack tables retire their least recently used entries, a host still reading keeps its pack, and a link lifetime
///     past its own-offset cap stops appending records it cannot serve.
/// </summary>
public sealed class SpacePackRetentionProofTests {
    private static readonly int Cycles = 2 * LinkedGeometryStore.MaxPacks + 10;

    [Test]
    public void WitnessTableKeepsRecentLinkGenerationsAndRetiresOldOnes() {
        using var files = new Folder();
        var link = Lifetime("link-a");
        LinkedGeometryStore.Witnessed.Clear();
        LinkedGeometryStore Generation(string name) => new(Path.Combine(files.Root, name)) { Lifetime = link };
        Run(Generation("hot"), "hot", Witness);
        for (var i = 0; i < Cycles; i++) {
            Run(Generation($"c{i}"), $"c{i}", Witness);
            Assert.That(Run(Generation("hot"), "hot", Witness).Sampled, Is.Zero, $"The hot generation was resampled at cycle {i}.");
        }
        Assert.That(LinkedGeometryStore.Witnessed.Count, Is.EqualTo(LinkedGeometryStore.MaxPacks));
        Assert.That(Run(Generation($"c{Cycles - 1}"), $"c{Cycles - 1}", Witness).Sampled, Is.Zero);
        Assert.That(Run(Generation($"c{Cycles - 2}"), $"c{Cycles - 2}", Witness).Sampled, Is.Zero);
        Assert.That(Run(Generation("c0"), "c0", Witness).Sampled, Is.EqualTo(1), "The oldest generation must be sampled again.");
    }

    [Test]
    public void HostPackTableKeepsTheLiveHostsPackAndRetiresOldGenerations() {
        using var files = new Folder();
        LinkedGeometryStore.RootOverride = files.Root;
        try {
            var (a, b) = (Lifetime("host-a"), Lifetime("host-b"));
            LinkedGeometryStore Host(LinkedGeometryStore.OpenLifetime lifetime, long epoch) =>
                LinkedGeometryStore.Host(new LinkedGeometryStore.HostPackGeneration(lifetime, epoch), "v1");
            var live = Host(b, 0).PackPath;
            Run(Host(b, 0), "b");
            var generations = new List<string>();
            for (var i = 0; i < Cycles; i++) {
                var next = Host(a, i);
                generations.Add(next.PackPath);
                Run(next, "a");
                Assert.That(File.Exists(live), Is.True, $"Host B's live pack was deleted at cycle {i}.");
                Assert.That(Run(Host(b, 0), "b").Hits, Is.EqualTo(1));
            }
            using (Host(b, 0).Open()) {
                for (var i = Cycles; i < Cycles + LinkedGeometryStore.MaxPacks + 2; i++) {
                    var next = Host(a, i);
                    generations.Add(next.PackPath);
                    Run(next, "a");
                }
                Assert.That(File.Exists(live), Is.True, "A held pack is never deleted.");
            }
            Assert.That(Run(Host(b, 0), "b").Hits, Is.EqualTo(1));
            Assert.That(generations.Count(File.Exists), Is.EqualTo(LinkedGeometryStore.MaxPacks - 1));
            Assert.That(File.Exists(generations[0]), Is.False, "The oldest generation must leave the disk.");
            Assert.That(generations.Skip(generations.Count - 2).All(File.Exists), Is.True);
        } finally { LinkedGeometryStore.RootOverride = null; }
    }

    [Test]
    public void ALinkLifetimePastItsOwnOffsetCapRereadsFreshWithoutGrowingThePack() {
        using var files = new Folder();
        var dir = Path.Combine(files.Root, "shared");
        Run(new LinkedGeometryStore(dir), "other");
        using var store = new LinkedGeometryStore(dir) { Lifetime = Lifetime("link-a3") };
        store.Open(Witness, _ => false); // The other link's record is never drawn, so no sample passes.
        for (var i = 0; i < 4096 + 8; i++) store.Read($"own-{i}", () => Geometry($"own-{i}"));
        store.Read("own-10", () => throw new InvalidOperationException("An own append inside the cap is served."));
        var hits = store.Stats.Hits;
        var size = new FileInfo(store.PackPath).Length;
        for (var i = 0; i < 10; i++)
            Assert.That(store.Read("own-4100", () => Geometry("own-4100")).Acquisition.SubjectUniqueId, Is.EqualTo("own-4100"));
        Assert.That(new FileInfo(store.PackPath).Length, Is.EqualTo(size), "Rereads past the cap appended again.");
        Assert.That(store.Stats.Hits, Is.EqualTo(hits), "An unwitnessed record was served.");
        store.Dispose();
        // The next open of this link lifetime samples its own records past the cap, so reuse recovers.
        store.Open(Witness, text => text.StartsWith("own-", StringComparison.Ordinal));
        store.Read("own-4100", () => throw new InvalidOperationException("A sampled record past the cap is not served."));
        Assert.That((store.Stats.Sampled > 0, store.Stats.Discarded), Is.EqualTo((true, false)));
    }

    private static LinkedGeometryStore.Geometry? Witness(string text) => Geometry(text);

    private static LinkedGeometryStore.Geometry Geometry(string text) =>
        new([], [], new Acquisition(new Pe.Shared.RevitData.Space.Placement("pack-retention", null), text, AcquisitionOutcome.Empty, AcquisitionReason.None));

    private static LinkedGeometryStore.OpenLifetime Lifetime(string key) => new(new DocumentKey(key), new OpenFence($"{key}-incarnation", $"{key}-open", 1));

    private static LinkedGeometryStore.Counters Run(LinkedGeometryStore store, string text, Func<string, LinkedGeometryStore.Geometry?>? witness = null) {
        using (store.Open(witness)) {
            Assert.That(store.Read(text, () => Geometry(text)).Acquisition.SubjectUniqueId, Is.EqualTo(text));
            return store.Stats;
        }
    }

    private sealed class Folder : IDisposable {
        public string Root { get; } = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), $"pe-pack-retention-{Guid.NewGuid():N}")).FullName;
        public void Dispose() => Directory.Delete(this.Root, true);
    }
}
