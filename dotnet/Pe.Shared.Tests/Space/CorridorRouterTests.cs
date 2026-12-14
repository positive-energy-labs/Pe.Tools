using System.Diagnostics;
using System.Numerics;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.Tests.Space;

/// <summary>
///     Real geometry, real SweepCore, no mocks: synthetic closed-box rooms for the router's invariants, and the exported
///     Chadds East Garage PSC1 scene (host + IFC link) for timings on 244k real triangles.
/// </summary>
[TestFixture]
public sealed class CorridorRouterTests {
    private const string ChaddsScene = "35cd3628b78dc143825f656e8aca6bfaa7874efc7f6b2671ddf8f92560930078.bin";
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    [Test]
    public void BeamAcrossTheWholeRoomForcesA3DDuckAndCertifiesClear() {
        // A 2 ft deep girder spans the full corridor width at the trunk elevation and meets the ceiling, so no fixed-Z
        // route exists: the only way across is to drop under it.
        var source = Source(Box(1, 19, -2, 7.5, 21, 26, 12.5), Box(2, -5, -5, -1, 45, 25, 0), Box(3, -5, -5, 12, 45, 25, 13));
        var request = new RouteRequest(new Aabb(0, 0, 0.5, 40, 20, 11.5),
            new PortPose(2, 10, 9, 1, 0, 0), new PortPose(38, 10, 9, -1, 0, 0), new DuctProfile(2, 1), MaxOptions: 1);

        var straight = Verbs.SweepCore([source], Complete(), [(2, 10, 9), (38, 10, 9)], 2, 1, 0.167, Filter.Default);
        Assert.That(straight.Segments.Single().Verdict, Is.EqualTo("HIT"), "The fixed-elevation trunk must really clash with the beam.");

        var result = CorridorRouter.Solve([source], Complete(), request);
        Report("beam-duck", result);
        var best = result.Options.First();
        Assert.Multiple(() => {
            Assert.That(best.Verdict, Is.EqualTo("CLEAR"));
            Assert.That(best.CertifiedSegments.All(s => s.Verdict == "CLEAR"), Is.True);
            Assert.That(best.MinClearanceFt, Is.GreaterThanOrEqualTo(0.167));
            Assert.That(best.Polyline.Min(p => p[2]), Is.LessThanOrEqualTo(7.5 - 0.5 - 0.167 + 1e-6), "Must pass under the beam.");
            Assert.That(best.ElevationChanges, Is.GreaterThanOrEqualTo(2), "Drop and rise back to the port elevation.");
            Assert.That(best.Polyline[0], Is.EqualTo(new double[] { 2, 10, 9 }));
            Assert.That(best.Polyline[^1], Is.EqualTo(new double[] { 38, 10, 9 }));
        });
        AssertOrthogonalOr45(best);
    }

    [Test]
    public void ColumnGirderAndPipeRackYieldThreeDistinctCertifiedRoutes() {
        var source = DiversityRoom();
        var request = new RouteRequest(new Aabb(0, 0, 0.5, 40, 24, 11.5),
            new PortPose(2, 12, 8, 1, 0, 0), new PortPose(38, 12, 8, -1, 0, 0), new DuctProfile(1.5, 1));

        var result = CorridorRouter.Solve([source], Complete(), request);
        Report("diversity", result);
        var clear = result.Options.Where(o => o.Verdict == "CLEAR").ToList();
        Assert.That(clear, Has.Count.GreaterThanOrEqualTo(3), "Column + girder + rack should leave at least three distinct certified routes.");
        for (var i = 0; i < clear.Count; i++)
        for (var j = i + 1; j < clear.Count; j++) {
            var sep = CorridorRouter.Separation(clear[i].Polyline, clear[j].Polyline);
            TestContext.Progress.WriteLine($"  separation {clear[i].Label} vs {clear[j].Label}: {sep:F2} ft");
            Assert.That(sep, Is.GreaterThanOrEqualTo(1.0), $"{clear[i].Label} and {clear[j].Label} are near-duplicates.");
        }

        foreach (var o in clear) AssertOrthogonalOr45(o);
    }

    [Test]
    public void OneInchRodBetweenVoxelCentresIsCaughtBySweepInjectedAndRoutedAround() {
        // Lead points (3,10,6) and (29,10,6) put the trunk on voxel centres at y = 10. The 0.08 ft rod spans y 10.63..10.71,
        // between the y = 10.5 and 10.75 centres: the grid's fit test (blocked centres inside the profile + clearance box)
        // does not see it, yet the duct face at y = 10.5 is only 0.13 ft from it.
        var rod = Box(7, 16.085, 10.63, 0, 16.165, 10.71, 12);
        var source = Source(rod, Box(2, -5, -5, -1, 45, 25, 0), Box(3, -5, -5, 12, 45, 25, 13));
        var request = new RouteRequest(new Aabb(0, 0, 0.5, 32, 20, 11.5),
            new PortPose(2, 10, 6, 1, 0, 0), new PortPose(30, 10, 6, -1, 0, 0), new DuctProfile(1, 1), MaxOptions: 1);

        var naive = Verbs.SweepCore([source], Complete(), [(2, 10, 6), (30, 10, 6)], 1, 1, 0.167, Filter.Default);
        Assert.That(naive.Segments.Single().Verdict, Is.EqualTo("NEAR"), "The straight voxel-feasible trunk violates clearance at the rod.");
        Assert.That(naive.Segments.Single().Nearest!.ElementId, Is.EqualTo(7));

        var result = CorridorRouter.Solve([source], Complete(), request);
        Report("thin-rod", result);
        var best = result.Options.Single();
        Assert.Multiple(() => {
            Assert.That(result.RefinementRounds, Is.GreaterThanOrEqualTo(1), "SweepCore's witness must have been injected and re-solved.");
            Assert.That(best.Verdict, Is.EqualTo("CLEAR"));
            Assert.That(best.MinClearanceFt, Is.GreaterThanOrEqualTo(0.167));
            Assert.That(result.SteerField!.IsCurrent, Is.True, "The returned steering field must be rebuilt on the refined grid.");
        });
    }

    [Test]
    public void CostToGoalFieldSteersFiftyWaypointDragsUnderFiveMillisecondsEachAndAllCertifyClear() {
        var source = DiversityRoom();
        var from = new PortPose(2, 12, 8, 1, 0, 0);
        var request = new RouteRequest(new Aabb(0, 0, 0.5, 40, 24, 11.5), from, new PortPose(38, 12, 8, -1, 0, 0),
            new DuctProfile(1.5, 1), MaxOptions: 1);
        var field = CorridorRouter.Solve([source], Complete(), request).SteerField!;

        var warm = Stopwatch.StartNew();
        Assert.That(field.SteerThrough(from, [[10, 18, 8]]), Is.Not.Empty);
        warm.Stop();

        var routes = new List<IReadOnlyList<double[]>>();
        var sw = Stopwatch.StartNew();
        for (var i = 0; i < 50; i++) {
            var t = i / 49.0;
            // Drag across the room on the open side of the column, above the pipe rack and below the girder.
            double[] wp = [6 + 28 * t, i % 2 == 0 ? 18 : 17, 8];
            routes.Add(field.SteerThrough(from, [wp]));
        }

        sw.Stop();
        var avgMs = sw.Elapsed.TotalMilliseconds / 50;
        var certifySw = Stopwatch.StartNew();
        var verdicts = routes.Select(r => Verbs.SweepCore([source], Complete(), r.Select(p => (p[0], p[1], p[2])).ToArray(), 1.5, 1, 0.167,
            Filter.Default)).ToList();
        certifySw.Stop();
        TestContext.Progress.WriteLine($"[steer] goal field {field.BuildMs:F1} ms, first SteerThrough (builds from-port field) {warm.Elapsed.TotalMilliseconds:F1} ms, " +
            $"50 drags avg {avgMs * 1000:F0} us, certify 50 routes {certifySw.Elapsed.TotalMilliseconds:F1} ms");
        Assert.Multiple(() => {
            Assert.That(avgMs, Is.LessThan(5.0));
            Assert.That(routes.All(r => r.Count >= 2), Is.True, "Every drag must produce a route.");
            for (var i = 0; i < verdicts.Count; i++) {
                var bad = verdicts[i].Segments.FirstOrDefault(s => s.Verdict != "CLEAR");
                Assert.That(bad, Is.Null, $"Drag {i} segment {bad?.Index}: {bad?.Verdict} {bad?.ClearanceReason} gap {bad?.MinGapFt}");
            }
        });
    }

    [Test]
    public void IncompleteCoverageNeverCertifiesClear() {
        var source = Source(Box(1, 19, -2, 7.5, 21, 26, 12.5), Box(2, -5, -5, -1, 45, 25, 0), Box(3, -5, -5, 12, 45, 25, 13));
        var request = new RouteRequest(new Aabb(0, 0, 0.5, 40, 20, 11.5),
            new PortPose(2, 10, 9, 1, 0, 0), new PortPose(38, 10, 9, -1, 0, 0), new DuctProfile(2, 1), MaxOptions: 2);

        var result = CorridorRouter.Solve([source], UnloadedLink(), request);
        Report("unknown", result);
        Assert.That(result.Options, Is.Not.Empty);
        Assert.Multiple(() => {
            foreach (var o in result.Options) {
                Assert.That(o.Verdict, Is.EqualTo("UNKNOWN"), o.Label);
                Assert.That(o.ClearanceReason, Is.EqualTo("incomplete-coverage"), o.Label);
                Assert.That(o.MinClearanceFt, Is.Null, o.Label);
            }
        });
    }

    [Test]
    public void ChaddsEastGarageMechanicalRoomRealSceneBenchmark() {
        var path = Path.Combine(RepoRoot(), ".artifacts", "pe-tools", "cache", "space-scenes", ChaddsScene);
        if (!File.Exists(path)) Assert.Ignore($"Chadds PSC1 scene not present: {path}");

        var loadSw = Stopwatch.StartNew();
        var scene = Psc1SceneReader.Read(path);
        loadSw.Stop();
        var loaded = scene.Sources.Sum(s => s.Tris.Length);
        TestContext.Progress.WriteLine($"[chadds] PSC1 {scene.Triangles} triangles ({loaded} non-degenerate) in {scene.Sources.Count} sources " +
            $"({string.Join(", ", scene.Sources.Select(s => $"{s.Kind}:{s.Tris.Length}"))}), read + BVH {loadSw.Elapsed.TotalMilliseconds:F0} ms, " +
            $"evidence complete={scene.Evidence.HasCompleteCoverage()} ({scene.Evidence.Coverage.Count} coverage gaps)");
        Assert.That(scene.Triangles, Is.EqualTo(244_007));

        // The scene was exported around the East Garage mechanical room; route Level 1 (z 0) to under Level 2 (z 12.5).
        var b = scene.Bounds;
        var corridor = new Aabb(b.MinX + 1, b.MinY + 1, 0.5, b.MaxX - 1, b.MaxY - 1, 12.0);
        var profile = new DuctProfile(16 / 12.0, 10 / 12.0);
        var midY = (corridor.MinY + corridor.MaxY) / 2;
        var from = FreePort(scene, corridor, profile, corridor.MinX + 3, midY, 9, 1);
        var to = FreePort(scene, corridor, profile, corridor.MaxX - 3, midY, 9, -1);
        TestContext.Progress.WriteLine($"[chadds] corridor {Fmt(corridor)}, from ({from.X:F2},{from.Y:F2},{from.Z:F2}) to ({to.X:F2},{to.Y:F2},{to.Z:F2})");

        var request = new RouteRequest(corridor, from, to, profile);
        var result = CorridorRouter.Solve(scene.Sources, scene.Evidence, request);
        Report("chadds", result);
        Assert.That(result.Options, Is.Not.Empty, "The mechanical room must admit at least one route.");
        Assert.Multiple(() => {
            foreach (var o in result.Options) {
                Assert.That(o.Verdict, Is.Not.EqualTo("CLEAR"), "Three unloaded links: coverage is incomplete, CLEAR would be a lie.");
                Assert.That(o.CertifiedSegments.Count(s => s.Verdict == "HIT"), Is.Zero, $"{o.Label} clashes with observed geometry.");
            }
        });

        var field = result.SteerField!;
        _ = field.SteerThrough(from, [[corridor.MinX + 8, corridor.MinY + 6, 9]]);
        var steerSw = Stopwatch.StartNew();
        var steered = new List<IReadOnlyList<double[]>>();
        for (var i = 0; i < 20; i++) {
            var t = i / 19.0;
            double[] wp = [corridor.MinX + 6 + (corridor.MaxX - corridor.MinX - 12) * t, i % 2 == 0 ? corridor.MinY + 6 : corridor.MaxY - 6, 9];
            steered.Add(field.SteerThrough(from, [wp]));
        }

        steerSw.Stop();
        var certified = steered.Where(r => r.Count >= 2).Select(r => Verbs.SweepCore(scene.Sources, scene.Evidence,
            r.Select(p => (p[0], p[1], p[2])).ToArray(), profile.WidthFt, profile.HeightFt, 0.167, Filter.Default)).ToList();
        var steerVerdicts = certified.SelectMany(a => a.Segments).GroupBy(s => s.Verdict).Select(g => $"{g.Key}={g.Count()}");
        TestContext.Progress.WriteLine($"[chadds] SteerMs avg {steerSw.Elapsed.TotalMilliseconds / 20:F3} ms over 20 waypoint steers " +
            $"({steered.Count(r => r.Count >= 2)} routed); steered segment verdicts: {string.Join(", ", steerVerdicts)}");
    }

    private static PortPose FreePort(Psc1Scene scene, Aabb corridor, DuctProfile profile, double x, double y, double z, double nx) {
        var probe = FreeSpaceGrid.Build(scene.Sources, Filter.Default, corridor, 0.25, profile, 0.167, null, (x, y, z), (x, y, z));
        var all = (byte)(FreeSpaceGrid.FitX | FreeSpaceGrid.FitY | FreeSpaceGrid.FitVertical);
        // A free voxel with a free voxel one lead-length behind it, so the port and its lead run are both in open air.
        var cell = probe.Nearest(x, y, z, c => {
            if ((probe.Fit[c] & all) != all) return false;
            var p = probe.Center(c);
            var behind = probe.CellOf(p[0] - nx * 1.0, p[1], p[2]);
            return behind >= 0 && (probe.Fit[behind] & all) == all;
        }, maxRadius: 40);
        Assert.That(cell, Is.GreaterThanOrEqualTo(0), $"No free port voxel near ({x:F1},{y:F1},{z:F1}).");
        var c = probe.Center(cell);
        return new PortPose(c[0] - nx * 1.0, c[1], c[2], nx, 0, 0);
    }

    private static void Report(string name, RouteResult r) {
        TestContext.Progress.WriteLine($"[{name}] GridBuildMs={r.GridBuildMs:F1} SearchMs={r.SearchMs:F1} CertifyMs={r.CertifyMs:F1} " +
            $"RefinementRounds={r.RefinementRounds} ActiveVoxels={r.ActiveVoxels} SteerFieldMs={r.SteerField?.BuildMs:F1} options={r.Options.Count}");
        foreach (var o in r.Options) {
            var segs = string.Join(",", o.CertifiedSegments.GroupBy(s => s.Verdict).Select(g => $"{g.Key}={g.Count()}"));
            TestContext.Progress.WriteLine($"  {o.Label}: {o.Verdict} ({o.ClearanceReason}) len={o.LengthFt:F1} bends={o.BendCount} " +
                $"risers={o.ElevationChanges} minClr={o.MinClearanceFt?.ToString("F3") ?? "-"} score={o.Score:F1} segs[{segs}] " +
                $"z[{o.Polyline.Min(p => p[2]):F2}..{o.Polyline.Max(p => p[2]):F2}]");
        }
    }

    private static void AssertOrthogonalOr45(RouteOption o) {
        for (var i = 0; i + 1 < o.Polyline.Count; i++) {
            double dx = o.Polyline[i + 1][0] - o.Polyline[i][0], dy = o.Polyline[i + 1][1] - o.Polyline[i][1], dz = o.Polyline[i + 1][2] - o.Polyline[i][2];
            var horizontal = Math.Sqrt(dx * dx + dy * dy);
            if (Math.Abs(dz) > 1e-6) {
                Assert.That(horizontal, Is.LessThan(1e-6), $"{o.Label} segment {i} mixes rise and run.");
                continue;
            }

            var deg = Math.Atan2(Math.Abs(dy), Math.Abs(dx)) * 180 / Math.PI;
            Assert.That(new[] { 0.0, 45.0, 90.0 }.Min(a => Math.Abs(a - deg)), Is.LessThan(1.0), $"{o.Label} segment {i} runs at {deg:F1} degrees.");
        }
    }

    private static string Fmt(Aabb a) => $"[{a.MinX:F1},{a.MinY:F1},{a.MinZ:F1}]..[{a.MaxX:F1},{a.MaxY:F1},{a.MaxZ:F1}]";

    private static string RepoRoot() {
        for (var dir = new DirectoryInfo(TestContext.CurrentContext.TestDirectory); dir is not null; dir = dir.Parent)
            if (Directory.Exists(Path.Combine(dir.FullName, ".git")) || File.Exists(Path.Combine(dir.FullName, ".git")))
                return dir.FullName;
        return TestContext.CurrentContext.TestDirectory;
    }

    /// <summary>Column in the middle, a girder near the ceiling, and a pipe rack along one side.</summary>
    private static Verbs.ManagedSource DiversityRoom() => Source(
        Box(10, 19, 11, 0, 21, 13, 12),        // structural column on the straight line
        Box(11, 9.5, -2, 10, 10.5, 26, 12),     // high girder across the room
        Box(12, 25, 4, 6, 35, 6, 7),            // pipe rack
        Box(2, -5, -5, -1, 45, 30, 0),          // floor slab
        Box(3, -5, -5, 12, 45, 30, 13));        // roof slab

    private sealed record Element(long Id, double X0, double Y0, double Z0, double X1, double Y1, double Z1);

    private static Element Box(long id, double x0, double y0, double z0, double x1, double y1, double z1) => new(id, x0, y0, z0, x1, y1, z1);

    private static Verbs.ManagedSource Source(params Element[] elements) {
        var prims = new PrimRow[elements.Length];
        var starts = new int[elements.Length + 1];
        var tris = new List<Tri>();
        for (var i = 0; i < elements.Length; i++) {
            var e = elements[i];
            starts[i] = tris.Count;
            tris.AddRange(BoxTriangles(e).Select(t => { t.Prim = i; return t; }));
            prims[i] = new PrimRow(0, e.Id, $"uid-{e.Id}", "Structural Framing", PrimKind.Solid, new Aabb(e.X0, e.Y0, e.Z0, e.X1, e.Y1, e.Z1), 12);
        }

        starts[^1] = tris.Count;
        var arr = tris.ToArray();
        return new Verbs.ManagedSource(0, SourceKind.Host, "doc-host", new Placement("doc-host", null), null, null, prims, arr, starts, Bvh.Build(arr));
    }

    private static List<Tri> BoxTriangles(Element e) {
        float x0 = (float)e.X0, y0 = (float)e.Y0, z0 = (float)e.Z0, x1 = (float)e.X1, y1 = (float)e.Y1, z1 = (float)e.Z1;
        Vector3 v000 = new(x0, y0, z0), v100 = new(x1, y0, z0), v110 = new(x1, y1, z0), v010 = new(x0, y1, z0);
        Vector3 v001 = new(x0, y0, z1), v101 = new(x1, y0, z1), v111 = new(x1, y1, z1), v011 = new(x0, y1, z1);
        var tris = new List<Tri>(12);
        void Quad(Vector3 a, Vector3 b, Vector3 c, Vector3 d) {
            tris.Add(new Tri { A = a, B = b, C = c });
            tris.Add(new Tri { A = a, B = c, C = d });
        }

        Quad(v000, v010, v110, v100);
        Quad(v000, v100, v101, v001);
        Quad(v010, v011, v111, v110);
        Quad(v000, v001, v011, v010);
        Quad(v100, v110, v111, v101);
        Quad(v001, v101, v111, v011);
        return tris;
    }

    private static SpatialEvidence Complete() {
        var host = new Placement("doc-host", null);
        return new SpatialEvidence("doc-host", 1, new DateTime(2026, 12, 14, 0, 0, 0, DateTimeKind.Utc), SpatialEvidence.HostInternalFt,
            new Resolved([SourceKind.Host], ["Structural Framing"], [PrimKind.Solid, PrimKind.Mesh], [], []),
            [new SourceObservation(host, "doc-host", new SourceRevision(RevisionKind.Observed, 1, "v1", null), Identity, SceneSourceState.Loaded)],
            [], []);
    }

    private static SpatialEvidence UnloadedLink() {
        var host = new Placement("doc-host", null);
        var link = new Placement("doc-host", "unloaded-link-uid");
        return new SpatialEvidence("doc-host", 1, new DateTime(2026, 12, 14, 0, 0, 0, DateTimeKind.Utc), SpatialEvidence.HostInternalFt,
            new Resolved([SourceKind.Host, SourceKind.RevitLink], ["Structural Framing"], [PrimKind.Solid, PrimKind.Mesh], [], []),
            [
                new SourceObservation(host, "doc-host", new SourceRevision(RevisionKind.Observed, 1, "v1", null), Identity, SceneSourceState.Loaded),
                new SourceObservation(link, null, new SourceRevision(RevisionKind.Unavailable, null, null, RevisionUnavailableReason.SourceUnread), Identity,
                    SceneSourceState.Unloaded),
            ],
            [],
            [new CoverageGap(link, null, CoverageReason.SourceUnread, 1)]);
    }
}
