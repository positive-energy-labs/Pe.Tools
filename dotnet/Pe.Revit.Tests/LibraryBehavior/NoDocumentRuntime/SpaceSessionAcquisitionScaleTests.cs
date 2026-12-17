using System.Diagnostics;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Chadds R25 (2026-12-16): a detailed scene over a dense Global IFC link newly tessellated 38,806 elements and
///     ran past 63 s; the radius 12 picture right after radius 10 was just as slow. The single consolidated
///     <see cref="SpaceAcquisitionStore" /> keeps recording, re-reading, eviction, and revision pruning O(1).
/// </summary>
public sealed class SpaceSessionAcquisitionScaleTests {
    private const int Elements = 40_000;
    private const int TrianglesPerElement = 150;

    [Test]
    public void FortyThousandElementSceneRecordsReReadsAndEvictsInMilliseconds() {
        var host = $"scale-test:{Guid.NewGuid():N}";
        var other = $"scale-test:{Guid.NewGuid():N}";
        var scope = Scope(host, 1);
        var keys = Enumerable.Range(0, Elements).Select(i => Key(host, i)).ToArray();
        var geometry = Geometry(TrianglesPerElement);
        try {
            var record = Stopwatch.StartNew();
            foreach (var key in keys) SpaceAcquisitionStore.Record(scope, key, geometry);
            record.Stop();

            var reRead = Stopwatch.StartNew();
            var hits = keys.Count(key => SpaceAcquisitionStore.TryGet(scope, key, out _));
            reRead.Stop();

            var otherScope = Scope(other, 1);
            var evict = Stopwatch.StartNew();
            for (var i = 0; i < Elements / 2; i++) SpaceAcquisitionStore.Record(otherScope, Key(other, i), geometry);
            evict.Stop();

            TestContext.Progress.WriteLine(
                $"record {Elements}: {record.ElapsedMilliseconds} ms; re-read: {reRead.ElapsedMilliseconds} ms ({hits} hits); " +
                $"evicting record {Elements / 2}: {evict.ElapsedMilliseconds} ms");

            Assert.That(hits, Is.EqualTo(Elements), "A warm scene re-read must hit every element the previous read recorded.");
            Assert.That(record.ElapsedMilliseconds, Is.LessThan(2_000), "Recording one dense scene must not be quadratic.");
            Assert.That(reRead.ElapsedMilliseconds, Is.LessThan(500), "Re-reading one dense scene must be lookups only.");
            Assert.That(evict.ElapsedMilliseconds, Is.LessThan(2_000), "Eviction must not sort the store per insert.");
            Assert.That(SpaceAcquisitionStore.TryGet(scope, keys[0], out _), Is.False, "The least recently used element is evicted first.");
            Assert.That(SpaceAcquisitionStore.TryGet(scope, keys[^1], out _), Is.True, "Recently used elements survive eviction.");
            Assert.That(SpaceAcquisitionStore.TryGet(otherScope, Key(other, Elements / 2 - 1), out _), Is.True);

            SpaceAcquisitionStore.Record(Scope(host, 2), Key(host, -1), geometry);
            Assert.That(SpaceAcquisitionStore.TryGet(scope, keys[^1], out _), Is.False, "An advanced source drops its older revision.");
            Assert.That(SpaceAcquisitionStore.TryGet(Scope(host, 2), Key(host, -1), out _), Is.True);
        } finally {
            SpaceAcquisitionStore.Closed(host);
            SpaceAcquisitionStore.Closed(other);
        }
    }

    private static SourceContentScope Scope(string document, long revision) =>
        new(new DocumentBasisRef(document, document, new DocumentOpenFence("scale-incarnation", "scale-open", 1), revision), "");

    private static ObservationKey Key(string document, int element) =>
        new(document, $"element-{element}", "version-1", RepresentationKind.NativeMesh);

    private static SpaceAcquisitionStore.LocalGeometry Geometry(int triangles) => new(
        [new PrimRow(0, 1, "element", "Generic Models", PrimKind.Solid, Aabb.Empty, triangles)],
        new Tri[triangles],
        AcquisitionOutcome.Acquired,
        AcquisitionReason.None);
}
