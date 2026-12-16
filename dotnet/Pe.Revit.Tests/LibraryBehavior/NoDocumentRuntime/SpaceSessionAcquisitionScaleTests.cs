using System.Diagnostics;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Chadds R25 (2026-12-16): a detailed scene over a dense Global IFC link newly tessellated 38,806 elements and
///     ran past 63 s; the radius 12 picture right after radius 10 was just as slow. Session memory pruned by scanning
///     every key, and sorted every entry once over its triangle cap, on each element recorded, and the cap sat below
///     one full scene, so a same-order re-read evicted each element just before asking for it.
///     Store-level: the scene path through Partition.ReadSessionScene / RecordSessionScene needs a live link.
/// </summary>
public sealed class SpaceSessionAcquisitionScaleTests {
    private const int Elements = 40_000;
    // 40,000 x 150 = 6M triangles: what one scene at its 3M cap may acquire (SceneBudget: 2 x the cap).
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
            foreach (var key in keys) SessionAcquisition.Record(scope, key, geometry);
            record.Stop();

            // Radius 12 right after radius 10 asks for the same elements in the same order.
            var reRead = Stopwatch.StartNew();
            var hits = keys.Count(key => SessionAcquisition.TryGet(scope, key, out _));
            reRead.Stop();

            // A second source pushes past the cap: eviction must stay O(1) per insert and drop least recent first.
            var otherScope = Scope(other, 1);
            var evict = Stopwatch.StartNew();
            for (var i = 0; i < Elements / 2; i++) SessionAcquisition.Record(otherScope, Key(other, i), geometry);
            evict.Stop();

            TestContext.Progress.WriteLine(
                $"record {Elements}: {record.ElapsedMilliseconds} ms; re-read: {reRead.ElapsedMilliseconds} ms ({hits} hits); " +
                $"evicting record {Elements / 2}: {evict.ElapsedMilliseconds} ms");

            Assert.That(hits, Is.EqualTo(Elements), "A warm scene re-read must hit every element the previous read recorded.");
            Assert.That(record.ElapsedMilliseconds, Is.LessThan(2_000), "Recording one dense scene must not be quadratic.");
            Assert.That(reRead.ElapsedMilliseconds, Is.LessThan(500), "Re-reading one dense scene must be lookups only.");
            Assert.That(evict.ElapsedMilliseconds, Is.LessThan(2_000), "Eviction must not sort the store per insert.");
            Assert.That(SessionAcquisition.TryGet(scope, keys[0], out _), Is.False, "The least recently used element is evicted first.");
            Assert.That(SessionAcquisition.TryGet(scope, keys[^1], out _), Is.True, "Recently used elements survive eviction.");
            Assert.That(SessionAcquisition.TryGet(otherScope, Key(other, Elements / 2 - 1), out _), Is.True);

            // A source revision advance prunes its older revision once.
            SessionAcquisition.Record(Scope(host, 2), Key(host, -1), geometry);
            Assert.That(SessionAcquisition.TryGet(scope, keys[^1], out _), Is.False, "An advanced source drops its older revision.");
            Assert.That(SessionAcquisition.TryGet(Scope(host, 2), Key(host, -1), out _), Is.True);
        } finally {
            SessionAcquisition.Closed(host);
            SessionAcquisition.Closed(other);
        }
    }

    private static SessionAcquisition.SourceScope Scope(string document, long revision) =>
        new(new DocumentBasisRef(document, document, new DocumentOpenFence("scale-incarnation", "scale-open", 1), revision), "");

    private static ObservationKey Key(string document, int element) =>
        new(document, $"element-{element}", "version-1", RepresentationKind.NativeMesh);

    private static SessionAcquisition.LocalGeometry Geometry(int triangles) => new(
        [new PrimRow(0, 1, "element", "Generic Models", PrimKind.Solid, Aabb.Empty, triangles)],
        new Tri[triangles],
        AcquisitionOutcome.Acquired,
        AcquisitionReason.None);
}
