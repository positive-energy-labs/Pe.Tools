using System.Buffers.Binary;
using System.Diagnostics;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.Tests.Space;

[TestFixture]
public sealed class SpaceCorePerformanceTests {
    [Test]
    public void SceneClippingPreservesWindingAndAreaAcrossAllSixPlanesWithoutAllocating() {
        // The plane x + y + z = 0 intersects the cube in a regular hexagon.
        var triangle = new Tri { A = new(-4, -4, 8), B = new(8, -4, -4), C = new(-4, 8, -4) };
        var cube = new Aabb(-1, -1, -1, 1, 1, 1);
        Span<Vector3> polygon = stackalloc Vector3[16];
        var count = Scene.Clip(triangle, cube, polygon);
        Assert.That(count, Is.EqualTo(6));
        var area = Vector3.Zero;
        for (var i = 0; i < count; i++) {
            var p = polygon[i];
            Assert.That(Math.Max(Math.Abs(p.X), Math.Max(Math.Abs(p.Y), Math.Abs(p.Z))), Is.LessThanOrEqualTo(1.000001f));
            area += Vector3.Cross(p, polygon[(i + 1) % count]) / 2;
        }
        Assert.That(Vector3.Distance(area, new Vector3(3, 3, 3)), Is.LessThan(1e-5f));
        var before = GC.GetAllocatedBytesForCurrentThread();
        var total = 0;
        for (var i = 0; i < 10000; i++) total += Scene.Clip(triangle, cube, polygon);
        var allocated = GC.GetAllocatedBytesForCurrentThread() - before;
        Assert.That(total, Is.EqualTo(60000));
        Assert.That(allocated, Is.Zero);

        var touching = new Tri { A = new(1, 0, 0), B = new(2, 1, 0), C = new(2, -1, 0) };
        Assert.That(Scene.Clip(touching, cube, polygon), Is.Zero);
        var inside = new Tri { A = Vector3.Zero, B = Vector3.UnitX, C = Vector3.UnitY };
        Assert.That(Scene.Clip(inside, cube, polygon), Is.EqualTo(3));
        Assert.That(polygon.Slice(0, 3).ToArray(), Is.EqualTo(new[] { inside.A, inside.B, inside.C }));
    }

    [Test]
    public void SceneVertexChunksMatchLittleEndianFloatStreamIncludingPartialTail() {
        using var actual = new MemoryStream();
        using var expected = new MemoryStream();
        using var reference = new BinaryWriter(expected, Encoding.UTF8, leaveOpen: true);
        using (var writer = new SceneVertexWriter(actual)) {
            for (var i = 0; i < 5001; i++) {
                var t = new Tri { A = new(i, -i, i / 7f), B = new(-0f, 1, 2), C = new(-3, 4, 5), Prim = i };
                writer.Write(t);
                reference.Write(t.A.X); reference.Write(t.A.Y); reference.Write(t.A.Z);
                reference.Write(t.B.X); reference.Write(t.B.Y); reference.Write(t.B.Z);
                reference.Write(t.C.X); reference.Write(t.C.Y); reference.Write(t.C.Z);
            }
            writer.Flush();
        }
        Assert.That(actual.CanWrite, Is.True);
        Assert.That(actual.ToArray().AsSpan().SequenceEqual(expected.ToArray()), Is.True);
    }

    [Test]
    public void BvhBuildAndQueriesMatchBruteForceOn100kTrianglesWithLowAllocations() {
        const int Count = 100_000;
        var tris = GenerateTriangles(Count, seed: 0x5EED1234u);

        // Warm up JIT before measuring allocations and build speed.
        _ = Bvh.Build(tris[..64]);

        var allocBefore = GC.GetAllocatedBytesForCurrentThread();
        var sw = Stopwatch.StartNew();
        var bvh = Bvh.Build(tris);
        sw.Stop();
        var allocBytes = GC.GetAllocatedBytesForCurrentThread() - allocBefore;

        TestContext.Progress.WriteLine($"BVH 100k build: {sw.Elapsed.TotalMilliseconds:F1} ms, allocated {allocBytes / (1024.0 * 1024.0):F2} MiB");
        Assert.That(sw.Elapsed.TotalMilliseconds, Is.LessThan(2000), "In-place O(N log N) BVH build should finish well under 2 s.");
        // Fixed arrays: order (400 KB) + cx/cy/cz (1.2 MB) + nodes (~1.6 MB) ~= 3.2 MiB; old per-node sort allocated >40 MiB.
        Assert.That(allocBytes, Is.LessThan(6L * 1024 * 1024), "In-place QuickSelect BVH must avoid per-node heap allocations.");

        // Exact ray query parity against brute force across 20 rays.
        var rng = new Random(42);
        var rayHits = 0;
        for (var q = 0; q < 20; q++) {
            double ox = (rng.NextDouble() * 400.0) - 50.0;
            double oy = (rng.NextDouble() * 400.0) - 50.0;
            double oz = (rng.NextDouble() * 120.0) - 20.0;
            double dx = (rng.NextDouble() * 2.0) - 1.0;
            double dy = (rng.NextDouble() * 2.0) - 1.0;
            double dz = (rng.NextDouble() * 2.0) - 1.0;
            const double MaxDist = 500.0;

            var gotHit = bvh.FirstHitAlongRay(ox, oy, oz, dx, dy, dz, MaxDist, null, out var gotDist, out var gotTri);

            var len = Math.Sqrt((dx * dx) + (dy * dy) + (dz * dz));
            var ex = ox + ((dx / len) * MaxDist);
            var ey = oy + ((dy / len) * MaxDist);
            var ez = oz + ((dz / len) * MaxDist);
            var bestDist = double.PositiveInfinity;
            var bestTri = -1;
            for (var i = 0; i < tris.Length; i++) {
                if (!Geom.Pierces(ox, oy, oz, ex, ey, ez, in tris[i], out var s)) continue;
                var d = s * MaxDist;
                if (d < bestDist) { bestDist = d; bestTri = i; }
            }

            Assert.That(gotHit, Is.EqualTo(bestTri >= 0), $"Ray {q} hit mismatch.");
            if (gotHit) {
                rayHits++;
                Assert.That(gotDist, Is.EqualTo(bestDist).Within(1e-9), $"Ray {q} distance mismatch.");
                Assert.That(gotTri, Is.GreaterThanOrEqualTo(0));
            }
        }
        Assert.That(rayHits, Is.GreaterThan(0), "Test rays should hit real triangles.");

        // Exact oriented-box query parity against brute force across 10 boxes.
        for (var q = 0; q < 10; q++) {
            double x0 = rng.NextDouble() * 300.0;
            double y0 = rng.NextDouble() * 300.0;
            double z0 = rng.NextDouble() * 80.0;
            var frame = BoxFrame.FromSegment(x0, y0, z0, x0 + 6.0, y0 + 4.0, z0 + 0.5, 2.0, 1.5);
            const double Cap = 12.0;

            var gotIdx = bvh.ClosestToBox(in frame, Cap, null, out var gotDist, out _, out var examined);

            var expectedDist = Cap;
            var expectedIdx = -1;
            for (var i = 0; i < tris.Length; i++) {
                var d = Geom.BoxTriangle(in frame, in tris[i], expectedDist, out _);
                if (d < expectedDist) { expectedDist = d; expectedIdx = i; }
            }

            Assert.That(gotIdx >= 0, Is.EqualTo(expectedIdx >= 0), $"Box {q} hit presence mismatch.");
            Assert.That(gotDist, Is.EqualTo(expectedDist).Within(1e-9), $"Box {q} signed distance mismatch.");
            Assert.That(examined, Is.LessThan(tris.Length / 10), $"Box {q} should prune most of the 100k tree.");
        }

        // Duplicate-centroid stress test: 20k identical-centroid triangles must finish in linear time.
        var dupTris = new Tri[20_000];
        for (var i = 0; i < dupTris.Length; i++) {
            var angle = (i % 360) * (MathF.PI / 180f);
            dupTris[i] = new Tri {
                A = new Vector3(MathF.Cos(angle), MathF.Sin(angle), 0),
                B = new Vector3(-MathF.Cos(angle), -MathF.Sin(angle), 0),
                C = new Vector3(0, 0, 1f),
                Prim = i,
            };
        }
        var dupSw = Stopwatch.StartNew();
        var dupBvh = Bvh.Build(dupTris);
        dupSw.Stop();
        Assert.That(dupSw.Elapsed.TotalMilliseconds, Is.LessThan(500), "3-way QuickSelect must handle duplicate centroids in linear time.");
        Assert.That(dupBvh.Walk(2), Is.Not.Empty);
    }

    [Test]
    public void PartitionGeometryBuildsBvhLazilyAndTracksCategoriesInLinearTime() {
        var tris = GenerateTriangles(25_000, seed: 0xABCD1234u);
        var prims = new PrimRow[100];
        var perPrim = tris.Length / prims.Length;
        for (var i = 0; i < prims.Length; i++) {
            prims[i] = new PrimRow(0, i + 1, $"uid-{i}", $"Category-{i % 10}", PrimKind.Solid,
                new Aabb(0, 0, 0, 1, 1, 1), perPrim);
        }

        var geom = new PartitionGeometry();
        geom.Adopt(tris, prims);

        Assert.That(geom.HasBvh, Is.False, "Adopt must NOT build the BVH eagerly.");
        Assert.That(geom.Categories, Is.EqualTo(Enumerable.Range(0, 10).Select(i => $"Category-{i}").OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray()));
        Assert.That(geom.HasBvh, Is.False, "Reading Categories must NOT trigger BVH construction.");

        var first = geom.Bvh;
        Assert.That(geom.HasBvh, Is.True, "Accessing .Bvh must materialize the tree lazily.");
        Assert.That(geom.Bvh, Is.SameAs(first), "Subsequent .Bvh accesses must reuse the materialized tree.");

        // O(N) category accumulation in RecordScene (formerly O(N^2) Concat().Distinct().ToArray()).
        var sceneGeom = new PartitionGeometry();
        var acq = new Acquisition(new Placement("doc", null), "uid", AcquisitionOutcome.Acquired, AcquisitionReason.None);
        var sw = Stopwatch.StartNew();
        for (var i = 0; i < 25_000; i++) {
            var row = new PrimRow(0, i, $"u-{i}", $"Cat-{i % 25:D2}", PrimKind.Solid, new Aabb(0, 0, 0, 1, 1, 1), 0);
            sceneGeom.RecordScene(new LinkedGeometryStore.Geometry([row], [], acq));
        }
        sw.Stop();
        Assert.That(sw.Elapsed.TotalMilliseconds, Is.LessThan(500), "25k RecordScene calls must run in O(N) time.");
        Assert.That(sceneGeom.Categories, Has.Count.EqualTo(25));
        Assert.That(sceneGeom.HasBvh, Is.False, "Scene recording must never construct a BVH.");
    }

    [Test]
    public void SceneBudgetThrottlesMemorySyscallsWhileEnforcingTriangleCaps() {
        var budget = new SceneBudget(maxTriangles: 500_000);
        for (var i = 0; i < 100_000; i++) {
            budget.Native();
            budget.AfterNative();
        }
        var diag = budget.Diagnostics();

        Assert.That(budget.NativeCalls, Is.EqualTo(100_000));
        // 200,000 Observe() calls throttled by 4,096 calls / 50 ms should sample ~50 times (plus start & end), never 200,000+.
        Assert.That(budget.MemorySamples, Is.InRange(2, 500), $"Expected throttled sampling, observed {budget.MemorySamples} samples.");
        Assert.That(diag.StartPrivateBytes, Is.GreaterThan(0));
        Assert.That(diag.EndPrivateBytes, Is.GreaterThan(0));
        Assert.That(diag.PeakPrivateBytes, Is.GreaterThanOrEqualTo(Math.Max(diag.StartPrivateBytes, diag.EndPrivateBytes)));

        var elemEx = Assert.Throws<SceneLimitException>(() => budget.Mesh(500_001, 0));
        Assert.That(elemEx!.Reason, Is.EqualTo("element-acquisition-limit"));

        var acqBudget = new SceneBudget(maxTriangles: 100_000);
        acqBudget.Mesh(80_000, 0);
        acqBudget.Mesh(80_000, 0);
        var acqEx = Assert.Throws<SceneLimitException>(() => acqBudget.Mesh(50_000, 0));
        Assert.That(acqEx!.Reason, Is.EqualTo("acquisition-budget"));
    }

    [Test]
    public void RotatedLinkCropTighteningPreservesContainmentAndReducesInflation() {
        // 200 ft x 10 ft x 12 ft corridor rotated 45 degrees in XY.
        var cos = Math.Cos(Math.PI / 4.0);
        var sin = Math.Sin(Math.PI / 4.0);
        (double X, double Y, double Z) Rot(double x, double y, double z) => ((x * cos) - (y * sin), (x * sin) + (y * cos), z);
        var corners = new[] {
            Rot(0, 0, 0), Rot(200, 0, 0), Rot(0, 10, 0), Rot(200, 10, 0),
            Rot(0, 0, 12), Rot(200, 0, 12), Rot(0, 10, 12), Rot(200, 10, 12),
        };

        var single = Pe.Revit.Space.Partition.TightenRotatedParallelepiped(corners, maxBoxes: 1).Single();
        var tightened = Pe.Revit.Space.Partition.TightenRotatedParallelepiped(corners, maxBoxes: 8);

        static double Volume(Aabb b) => (b.MaxX - b.MinX) * (b.MaxY - b.MinY) * (b.MaxZ - b.MinZ);
        var singleVol = Volume(single);
        var sumVol = tightened.Sum(Volume);

        Assert.That(tightened.Count, Is.InRange(2, 8));
        Assert.That(sumVol, Is.LessThan(singleVol * 0.35), "Subdividing a 45-degree corridor should cut AABB volume by >65%.");

        // Every sampled point in the rotated box must be covered by at least one tightened box.
        for (var iu = 0; iu <= 8; iu++)
        for (var iv = 0; iv <= 4; iv++)
        for (var iw = 0; iw <= 2; iw++) {
            var p = Rot(200.0 * iu / 8.0, 10.0 * iv / 4.0, 12.0 * iw / 2.0);
            var covered = tightened.Any(b =>
                p.X >= b.MinX - 1e-9 && p.X <= b.MaxX + 1e-9 &&
                p.Y >= b.MinY - 1e-9 && p.Y <= b.MaxY + 1e-9 &&
                p.Z >= b.MinZ - 1e-9 && p.Z <= b.MaxZ + 1e-9);
            Assert.That(covered, Is.True, $"Point ({p.X:F2}, {p.Y:F2}, {p.Z:F2}) must remain covered.");
        }

        // Axis-aligned box should stay a single box.
        var aligned = new[] {
            (0d, 0d, 0d), (100d, 0d, 0d), (0d, 50d, 0d), (100d, 50d, 0d),
            (0d, 0d, 10d), (100d, 0d, 10d), (0d, 50d, 10d), (100d, 50d, 10d),
        };
        Assert.That(Pe.Revit.Space.Partition.TightenRotatedParallelepiped(aligned, maxBoxes: 8), Has.Count.EqualTo(1));
    }

    [Test]
    public void DeterministicPsc1PublishProducesSingleSha256FilePreservesLiveReceiptAndPrunesCap() {
        var root = Directory.CreateTempSubdirectory("pe-psc1-test-").FullName;
        try {
            var vertexBytes = new byte[36]; // 1 triangle (9 float32s)
            using (var vw = new BinaryWriter(new MemoryStream(vertexBytes))) {
                vw.Write(0f); vw.Write(0f); vw.Write(0f);
                vw.Write(1f); vw.Write(0f); vw.Write(0f);
                vw.Write(0f); vw.Write(1f); vw.Write(0f);
            }

            var meta1 = SampleSceneMetadata(
                observedAt: new DateTime(2026, 12, 13, 10, 0, 0, DateTimeKind.Utc),
                nativeMs: 1234.5,
                memoryBytes: 500_000_000,
                levelMs: 42.1,
                requestedIds: [200, 100],
                newlyTessellated: 15);
            var meta2 = SampleSceneMetadata(
                observedAt: new DateTime(2026, 12, 13, 10, 5, 30, DateTimeKind.Utc),
                nativeMs: 18.2,
                memoryBytes: 620_000_000,
                levelMs: 3.4,
                requestedIds: [100, 200],
                newlyTessellated: 0);

            using var s1 = new MemoryStream(vertexBytes);
            using var s2 = new MemoryStream(vertexBytes);
            var first = SpaceSceneOps.Publish(meta1, s1, root);
            var second = SpaceSceneOps.Publish(meta2, s2, root);

            Assert.That(second.Id, Is.EqualTo(first.Id), "Identical unchanged scenes must hash to the exact same SHA-256 artifact id.");
            Assert.That(second.Bytes, Is.EqualTo(first.Bytes));
            Assert.That(Directory.GetFiles(root, "*.bin"), Has.Length.EqualTo(1), "Repeated publishes must not duplicate .bin files.");
            Assert.That(Directory.GetFiles(root, "*.tmp"), Is.Empty, "No temporary files may remain.");

            // Verify raw on-disk SHA-256 matches id (required by pe-routes.ts integrity check) and valid PSC1 framing.
            var diskPath = Path.Combine(root, first.Id + ".bin");
            var diskBytes = File.ReadAllBytes(diskPath);
            var diskSha = Convert.ToHexString(SHA256.HashData(diskBytes)).ToLowerInvariant();
            Assert.That(diskSha, Is.EqualTo(first.Id));
            Assert.That(BinaryPrimitives.ReadInt32LittleEndian(diskBytes.AsSpan(0, 4)), Is.EqualTo(0x31435350));
            var jsonLen = BinaryPrimitives.ReadInt32LittleEndian(diskBytes.AsSpan(4, 4));
            var vertexOffset = ((8 + jsonLen) + 3) & ~3;
            Assert.That(diskBytes.Length - vertexOffset, Is.EqualTo(vertexBytes.Length));
            Assert.That(diskBytes[vertexOffset..], Is.EqualTo(vertexBytes));
            var parsed = JObject.Parse(Encoding.UTF8.GetString(diskBytes, 8, jsonLen));
            Assert.That(parsed["format"]?.ToString(), Is.EqualTo("space-scene-v6"));

            // Live telemetry must remain intact on each returned receipt.
            Assert.That(first.Scene.Work.NativeMilliseconds, Is.EqualTo(1234.5));
            Assert.That(second.Scene.Work.NativeMilliseconds, Is.EqualTo(18.2));
            Assert.That(first.Scene.ObservedAt, Is.Not.EqualTo(second.Scene.ObservedAt));

            // Bounded byte-cap pruning deletes oldest .bin files first and preserves keepPath.
            var pruneDir = Path.Combine(root, "prune");
            Directory.CreateDirectory(pruneDir);
            var f1 = Path.Combine(pruneDir, "a.bin");
            var f2 = Path.Combine(pruneDir, "b.bin");
            var f3 = Path.Combine(pruneDir, "c.bin");
            var f4 = Path.Combine(pruneDir, "d.bin");
            foreach (var f in new[] { f1, f2, f3, f4 }) File.WriteAllBytes(f, new byte[1024]);
            var now = DateTime.UtcNow;
            File.SetLastWriteTimeUtc(f1, now.AddMinutes(-40));
            File.SetLastWriteTimeUtc(f2, now.AddMinutes(-30));
            File.SetLastWriteTimeUtc(f3, now.AddMinutes(-20));
            File.SetLastWriteTimeUtc(f4, now.AddMinutes(-10));

            var removed = SpaceSceneOps.PruneCache(pruneDir, maxBytes: 2048, keepPath: f4);
            Assert.That(removed, Is.EqualTo(2));
            Assert.That(File.Exists(f1), Is.False);
            Assert.That(File.Exists(f2), Is.False);
            Assert.That(File.Exists(f3), Is.True);
            Assert.That(File.Exists(f4), Is.True);
        } finally {
            Directory.Delete(root, true);
        }
    }

    [Test]
    public void GeometryLedgerBoundsRetentionPerDocumentElementAcrossEdits() {
        var oldKey = "ledger-test-old-" + Guid.NewGuid().ToString("N");
        var newKey = "ledger-test-new-" + Guid.NewGuid().ToString("N");
        try {
            for (var epoch = 0; epoch < 20; epoch++) {
                GeometryLedger.Touch(oldKey, 101);
                GeometryLedger.Touch(oldKey, 102);
            }
            Assert.That(GeometryLedger.Snapshot([oldKey]), Has.Count.EqualTo(2));

            GeometryLedger.Renamed(oldKey, newKey);
            Assert.That(GeometryLedger.Snapshot([oldKey]), Is.Empty);
            Assert.That(GeometryLedger.Snapshot([newKey]), Has.Count.EqualTo(2));

            GeometryLedger.Closed(newKey);
            Assert.That(GeometryLedger.Snapshot([newKey]), Is.Empty);
        } finally {
            GeometryLedger.Closed(oldKey);
            GeometryLedger.Closed(newKey);
        }
    }

    private static Tri[] GenerateTriangles(int count, uint seed) {
        var tris = new Tri[count];
        var state = seed;
        float NextFloat() {
            state = (state * 1664525u) + 1013904223u;
            return (state & 0x00FFFFFFu) / (float)0x01000000u;
        }
        for (var i = 0; i < count; i++) {
            var x = NextFloat() * 300f;
            var y = NextFloat() * 300f;
            var z = NextFloat() * 80f;
            var a = new Vector3(x, y, z);
            var b = new Vector3(x + 0.5f + NextFloat() * 3f, y + NextFloat() * 2f, z + NextFloat() * 1.5f);
            var c = new Vector3(x + NextFloat() * 2f, y + 0.5f + NextFloat() * 3f, z + NextFloat() * 1.5f);
            tris[i] = new Tri { A = a, B = b, C = c, Prim = i % 500 };
        }
        return tris;
    }

    private static SceneMetadata SampleSceneMetadata(
        DateTime observedAt,
        double nativeMs,
        long memoryBytes,
        double levelMs,
        IReadOnlyList<long> requestedIds,
        int newlyTessellated
    ) {
        var placement = new Placement("doc-a", null);
        var box = new Aabb(0, 0, 0, 1, 1, 0);
        var identity = new double[] { 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 };
        var resolved = new Resolved([SourceKind.Host], ["Generic Models"], [PrimKind.Solid], [], [], box, null, "meshes", true);
        var evidence = new SpatialEvidence(
            "doc-a", 7, observedAt, SpatialEvidence.HostInternalFt, resolved,
            [new SourceObservation(placement, "doc-a", new SourceRevision(RevisionKind.Observed, 7, "ver-1", null), identity, SceneSourceState.Loaded)],
            [new Acquisition(placement, "uid-1", AcquisitionOutcome.Acquired, AcquisitionReason.None)],
            []) {
            GeometryCost = new GeometryCost(1, 1, [new GeometrySourceCost("Host", null, 1, 0, 1)], newlyTessellated, 1)
        };
        var element = new SceneElement(
            new Handle("doc-a", 100, "uid-1", null, "Generic Models", PrimKind.Solid, null, null, HeightRole.Floor, null),
            0, 3, box, true, -2000151, SceneRepresentation.Mesh, null);
        var sourceRead = new SceneSourceRead(5, 1, new Dictionary<string, int> { ["sketch"] = 2, ["cad"] = 1 }, 0, 0,
            nativeMs, nativeMs * 0.4, nativeMs * 0.2, nativeMs * 0.4);
        var levels = new SceneLevels(
            [new SceneLevelSource(0, "doc-a", null, "Host", "loaded", 1, [], null)],
            [new SceneLevelPlane([0, 0, 0], [0, 0, 1], [new SceneLevelMember(0, 10, "lvl-1", "Level 1", 0, true, null)])],
            new SceneLevelWork(levelMs, memoryBytes, memoryBytes + 4096));
        return new SceneMetadata(
            "space-scene-v6", evidence, box, 1, [element], requestedIds, 0,
            [new SceneSource(placement, "doc-a", null, identity, SceneSourceState.Loaded, "Host", sourceRead, "file:host.rvt")],
            "context", [],
            new SceneWork(5, 1, 1, nativeMs, 1, 1, new SceneMemory(memoryBytes, memoryBytes + 8192, memoryBytes + 16384, 1_000_000), 1, 0,
                new Dictionary<string, double> { ["levels"] = levelMs, ["meshes"] = nativeMs - levelMs }),
            new SceneCompleteness(true, 0, 0, null), [], levels) {
            RequestedContextPaddingFt = 15,
            EffectiveContextPaddingFt = 15,
        };
    }
}
