using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

public sealed class SpaceGeometryTests {
    internal static Triangle3[] Box(Vec3 min, Vec3 max, int prim = 0) {
        Vec3[] corners = [
            min, new(max.X, min.Y, min.Z), new(max.X, max.Y, min.Z), new(min.X, max.Y, min.Z),
            new(min.X, min.Y, max.Z), new(max.X, min.Y, max.Z), max, new(min.X, max.Y, max.Z)
        ];
        var faces = new List<Triangle3>();
        void Quad(int a, int b, int c, int d) {
            faces.Add(new(corners[a], corners[b], corners[c], prim));
            faces.Add(new(corners[a], corners[c], corners[d], prim));
        }
        Quad(0, 1, 5, 4);
        Quad(1, 2, 6, 5);
        Quad(2, 3, 7, 6);
        Quad(3, 0, 4, 7);
        Quad(0, 3, 2, 1);
        Quad(4, 5, 6, 7);
        return faces.ToArray();
    }

    [Test]
    public void OpenShellCanWitnessContactButCannotCertifyAnInterior() {
        Triangle3[] shell = [
            new(new(10, 0, 0), new(10, 2, 0), new(10, 2, 2)),
            new(new(10, 0, 0), new(10, 2, 2), new(10, 0, 2))
        ];
        var tree = Bvh<Triangle3>.Build(shell);
        var along = new SweepPath([new(10.75, -2, 1), new(10.75, 4, 1)], 1, 0.5, 1);
        var across = new SweepPath([new(8, 1, 1), new(12, 1, 1)], 1, 0.5, 1);
        var near = along.Nearest(0, tree, null, out _)!.Value;
        Assert.That((near.Verdict, near.Gap, near.Point.X), Is.EqualTo(("NEAR", 0.25, 10d)));
        var hit = across.Nearest(0, tree, null, out _)!.Value;
        Assert.That(hit.Verdict, Is.EqualTo("HIT"));
        Assert.That(hit.Gap, Is.EqualTo(-0.53033).Within(1e-6));
        Assert.That(ClosedSolid.Classify(shell, new(9, 1, 1), PrimKind.Solid, true), Is.EqualTo(Containment.Unknown));
    }

    [Test]
    public void EnclosedProfileHasNoSurfaceWitnessAndAnIndependentInsideResult() {
        var faces = Box(default, new(20, 20, 20));
        var path = new SweepPath([new(8, 10, 10), new(12, 10, 10)], 1, 1, 1);
        Assert.That(path.Nearest(0, Bvh<Triangle3>.Build(faces), null, out _), Is.Null);
        var point = path.Segments[0].Centre;
        Assert.That(ClosedSolid.Classify(faces, point, PrimKind.Solid, true), Is.EqualTo(Containment.Inside));
        Assert.That(ClosedSolid.Classify(faces, new(21, 10, 10), PrimKind.Solid, true), Is.EqualTo(Containment.Outside));
        Assert.That(ClosedSolid.Classify(faces, new(20, 10, 10), PrimKind.Solid, true), Is.EqualTo(Containment.Unknown));
        Assert.That(ClosedSolid.Classify(faces, point, PrimKind.Solid, false), Is.EqualTo(Containment.Unknown));
        Assert.That(ClosedSolid.Classify(faces, point, PrimKind.Mesh, true), Is.EqualTo(Containment.Unknown));
        Assert.That(ClosedSolid.Classify(faces[..^1], point, PrimKind.Solid, true), Is.EqualTo(Containment.Unknown));
        Assert.That(ClosedSolid.Classify(faces.Append(faces[0]).ToArray(), point, PrimKind.Solid, true), Is.EqualTo(Containment.Unknown));
    }

    [Test]
    public void OppositeNestedShellsCannotCancelToOutside() {
        var outer = Box(default, new(20, 20, 20));
        var inner = Box(new(1, 1, 1), new(19, 19, 19)).Select(t => new Triangle3(t.A, t.C, t.B));
        Assert.That(ClosedSolid.Classify(outer.Concat(inner).ToArray(), new(10, 10, 10), PrimKind.Solid, true),
            Is.EqualTo(Containment.Unknown));
    }

    [Test]
    public void SparseReachRetainsTheElbowWithoutFillingTheInsideOfTheTurn() {
        var path = new SweepPath([default, new(100, 0, 0), new(100, 100, 0)], 2, 4, 0.25);
        Assert.That(path.Scope, Is.EqualTo(new Aabb(-0.25, -1.25, -2.25, 101.25, 100.25, 2.25)));
        var boxes = path.Reach.Select(corners => corners.Aggregate(Aabb.Empty, (box, p) => box.Include(p))).ToArray();
        var index = new SceneFocusIndex(boxes);
        var gap = new Aabb(49, 49, 0, 51, 51, 1);
        Assert.That(path.Scope.Contains(gap), Is.True);
        Assert.That(index.Overlaps(gap, 0), Is.False);
        Assert.That(index.DistanceSquared(gap), Is.EqualTo(47.75 * 47.75));
        Assert.That(index.Overlaps(new(100, -1.25, 2.25, 101, 0, 3), 0), Is.True);
        Assert.That(index.ContainedBy(path.Scope), Is.True);
    }

    [Test]
    public void ProbeUsesTheNearestAcceptedSurfaceInEachDirectionAndKeepsOpenEndsNull() {
        var lower = Box(default, new(2, 2, 1));
        var upper = Box(new(0, 0, 4), new(2, 2, 5), 1);
        var tree = Bvh<Triangle3>.Build([.. lower, .. upper]);
        var at = new Vec3(1, 1, 2.5);
        var obs = tree.Probe(at, 200, _ => true, ProbePurpose.Obstructions, _ => HeightRole.None, []);
        var room = tree.Probe(at, 200, _ => true, ProbePurpose.RoomHeights, _ => HeightRole.ByGeometry, [0]);
        Assert.That(obs.Down, Is.EqualTo(new RayHit(0, 1.5, 1)));
        Assert.That(room.Down, Is.EqualTo(new RayHit(0, 2.5, 0)));
        Assert.That(obs.Up, Is.EqualTo(new RayHit(1, 1.5, 4)));
        Assert.That(room.Up, Is.EqualTo(obs.Up));
        Assert.That(tree.Probe(at, 200, i => i == 0, ProbePurpose.Obstructions, _ => HeightRole.None, []).Up, Is.Null);
        Assert.That(tree.Probe(at, 1, _ => true, ProbePurpose.Obstructions, _ => HeightRole.None, []).Down, Is.Null);
    }

    [Test]
    public void SliceKeepsExactWallLinesBeyondThePlanClip() {
        var faces = Box(default, new(2, 2, 1));
        var bounds = new Aabb(0, 0, 0, 2, 2, 1);
        var pieces = HorizontalSlice.Pieces(faces, 0, faces.Length, bounds, 0.75, 0.25, new(-1, -1, 0, 1, 1, 0));
        Assert.That(pieces, Has.Count.EqualTo(8));
        Assert.That(pieces![0], Is.EqualTo(new double[] { 1.5, 0, 0.5, 0, 2, 0, 2, 0 }));
        Assert.That(pieces.SelectMany(ring => ring).Max(), Is.EqualTo(2));
        Assert.That(HorizontalSlice.Pieces(faces, 0, faces.Length, bounds, 0.25, 0.75, new(3, 3, 0, 4, 4, 0)), Is.Null);
    }

    private static Vec3[] Points(double[] ring) =>
        Enumerable.Range(0, ring.Length / 2).Select(i => new Vec3(ring[2 * i], ring[(2 * i) + 1], 0)).ToArray();

    private static double Area(double[] ring) {
        var p = Points(ring);
        var sum = 0.0;
        for (var i = 1; i + 1 < p.Length; i++) sum += (p[i] - p[0]).Cross(p[i + 1] - p[0]).Z;
        return sum / 2;
    }

    private static Vec3 At(Vec3 a, Vec3 b, double z) => a + ((b - a) * ((z - a.Z) / (b.Z - a.Z)));

    [Test]
    public void VerticalWallKeepsBothCutsOnBothEdges() {
        var wall = new Triangle3(new(1024, 1024, 0), new(1034, 1029, 0), new(1028, 1026, 10));
        Assert.That(HorizontalSlice.ClipToSlab(wall, 2, 8), Is.EqualTo(new double[] {
            1027.2, 1025.6, 1024.8, 1024.4, 1032.8, 1028.4, 1029.2, 1026.6
        }));
    }

    [TestCase(100000, 100000, 0, 100008.66025403784, 100005, 0, 100003.46410161514, 100002, 10)]
    public void DoubleVerticalWallTraceStaysOnItsCutsWithinTheInputExtent(
        double ax, double ay, double az, double bx, double by, double bz, double cx, double cy, double cz) =>
        AssertWallTrace(new(new(ax, ay, az), new(bx, by, bz), new(cx, cy, cz)));

    private static void AssertWallTrace(Triangle3 wall) {
        var ring = HorizontalSlice.ClipToSlab(wall, 8, 2);
        Assert.That(ring, Is.Not.Null);
        var points = Points(ring!);
        var corners = new[] { wall.A, wall.B, wall.C }.OrderBy(c => c.Z).ToArray();
        Assert.That(points, Has.Length.InRange(3, 5));
        Assert.That(points.All(p => p.X >= corners.Min(c => c.X) && p.X <= corners.Max(c => c.X)
            && p.Y >= corners.Min(c => c.Y) && p.Y <= corners.Max(c => c.Y)), Is.True);
        var origin = corners[0] with { Z = 0 };
        var dir = (corners[1] - corners[0]).Normalized();
        double Along(Vec3 p) => ((p with { Z = 0 }) - origin).Dot(dir);
        double Across(Vec3 p) => dir.Cross((p with { Z = 0 }) - origin).Z;
        var cuts = new[] { Along(At(corners[0], corners[2], 2)), Along(At(corners[1], corners[2], 2)) };
        var tolerance = 1e-9 * Math.Max(1, corners.Max(c => Math.Max(Math.Abs(c.X), Math.Abs(c.Y))));
        Assert.That(points.Min(Along), Is.EqualTo(cuts.Min()).Within(tolerance));
        Assert.That(points.Max(Along), Is.EqualTo(cuts.Max()).Within(tolerance));
        Assert.That(points.Select(Across), Is.All.EqualTo(0).Within(tolerance));
    }

    [TestCase(65536, 65536, 0, 65546, 65546, 10, 65541, 65541 + 2.9103830456733704E-11, 5, 0, 10, 3, 5 * 2.9103830456733704E-11)]
    public void GenuineSlopesKeepTheirArea(double ax, double ay, double az, double bx, double by, double bz,
        double cx, double cy, double cz, double z0, double z1, int vertices, double area) {
        var ring = HorizontalSlice.ClipToSlab(new(new(ax, ay, az), new(bx, by, bz), new(cx, cy, cz)), z0, z1)!;
        Assert.That(ring, Has.Length.EqualTo(2 * vertices));
        Assert.That(Math.Abs(Area(ring)), Is.EqualTo(area).Within(0.01).Percent);
    }

    [Test]
    public void PackedRotatedWallRetainsTheCapturedRingValues() {
        var c = (float)Math.Cos(Math.PI / 6);
        var s = (float)Math.Sin(Math.PI / 6);
        var wall = Triangle3.FromPacked(new(1024, 1024, 0), new(1024 + (10 * c), 1024 + (10 * s), 0),
            new(1024 + (4 * c), 1024 + (4 * s), 10), 0);
        Assert.That(HorizontalSlice.ClipToSlab(wall, 2, 8), Is.EqualTo(PackedRotatedWallRing));
    }

    private static readonly double[] PackedRotatedWallRing = [
        1026.771240234375, 1025.5999755859375, 1024.69287109375, 1024.4000244140625,
        1031.62109375, 1028.4000244140625, 1028.50341796875, 1026.5999755859375
    ];

    [Test]
    public void ReflectionsPreserveOutwardWindingAndTwoReflectionsRestoreTheMesh() {
        var frame = new Frame3(new(-60, 0, 0), new(-1, 0, 0), new(0, 1, 0), Vec3.UnitZ);
        var faces = Box(default, new(2, 2, 1), 7);
        var mirrored = faces.Select(frame.Place).ToArray();
        var center = new Vec3(-61, 1, 0.5);
        Assert.That(mirrored.All(t => (t.B - t.A).Cross(t.C - t.A).Dot(t.A - center) > 0), Is.True);
        Assert.That(mirrored.Select(frame.Place), Is.EqualTo(faces));
        Assert.That(ClosedSolid.Classify(mirrored, center, PrimKind.Solid, true), Is.EqualTo(Containment.Inside));
        var path = new SweepPath([new(-64, 1, 1.75), new(-58, 1, 1.75)], 1, 0.5, 1);
        var near = path.Nearest(0, Bvh<Triangle3>.Build(mirrored), null, out _)!.Value;
        Assert.That((near.Verdict, near.Gap, near.Point.Z, near.Prim), Is.EqualTo(("NEAR", 0.5, 1d, 7)));
    }

    [TestCase(false)]
    [TestCase(true)]
    public void LiveAndReplayedPlacementAgreeOnRotatedAndReflectedFrames(bool reflected) {
        var c = Math.Cos(Math.PI / 6);
        var s = Math.Sin(Math.PI / 6);
        var frame = reflected
            ? new Frame3(new(16, 0, 0), new(-1, 0, 0), new(0, 1, 0), Vec3.UnitZ)
            : new Frame3(new(24, 14, 3), new(c, s, 0), new(-s, c, 0), Vec3.UnitZ);
        var solid = Box(default, new(2, 2, 1));
        var ribbon = Box(new(5, 0, 0), new(6, 0.1, 0.1));
        PrimRow Row(long id, PrimKind kind, Triangle3[] faces) => new(0, id, "u" + id, "Generic Models", kind,
            faces.Aggregate(Aabb.Empty, (box, t) => box.Include(t.A).Include(t.B).Include(t.C)), faces.Length);
        PrimRow[] rows = [Row(1, PrimKind.Solid, solid), Row(2, PrimKind.Curve2D, ribbon)];
        var local = solid.Concat(ribbon).Select(t => Triangle3.FromPacked(Triangle3.Pack(t.A), Triangle3.Pack(t.B), Triangle3.Pack(t.C), 0)).ToArray();

        var live = frame.PlaceRows(rows, local, 3, PlacementPrecision.PackedFloat32, includeCurves: false);
        var replayed = frame.PlaceRows(rows, local, 3, PlacementPrecision.Double, includeCurves: true);

        Assert.That(live.Rows.Select(r => (r.ElementId, r.Source, r.Triangles)), Is.EqualTo(new[] { (1L, 3, 12) }), "Curves drop only when asked.");
        Assert.That(replayed.Rows.Select(r => r.ElementId), Is.EqualTo(new[] { 1L, 2L }));
        Assert.That(live.Triangles.All(t => t.Packed && t.Prim == 0), Is.True);
        var center = frame.Point(new Vec3(1, 1, 0.5));
        foreach (var t in live.Triangles)
            Assert.That((t.B - t.A).Cross(t.C - t.A).Dot(t.A - center), Is.GreaterThan(0), "Outward winding after placement.");
        for (var i = 0; i < live.Triangles.Length; i++) {
            var (a, b) = (live.Triangles[i], replayed.Triangles[i]);
            Assert.That(new[] { (a.A - b.A).Length, (a.B - b.B).Length, (a.C - b.C).Length }.Max(), Is.LessThan(1e-5));
        }
        var box = live.Rows[0].Box;
        var expected = live.Triangles.Aggregate(Aabb.Empty, (acc, t) => acc.Include(t.A).Include(t.B).Include(t.C));
        Assert.That(box, Is.EqualTo(expected), "Row bounds come from the placed triangles.");
        Assert.That(Math.Abs(box.MinX - replayed.Rows[0].Box.MinX), Is.LessThan(1e-5));
    }

    [TestCase(PlacementPrecision.Double)]
    [TestCase(PlacementPrecision.PackedFloat32)]
    public void ARowsExtentIsPlacedWithItsLink(PlacementPrecision precision) {
        var (c, s) = (Math.Cos(Math.PI / 6), Math.Sin(Math.PI / 6));
        var frame = new Frame3(new(100, 50, 3), new(c, s, 0), new(-s, c, 0), Vec3.UnitZ);
        var solid = Box(default, new(2, 2, 1));
        var row = new PrimRow(0, 1, "u1", "Generic Models", PrimKind.Solid, new(0, 0, 0, 2, 2, 1), solid.Length, Extent: new(0, 0, 0, 10, 4, 5));
        var placed = frame.PlaceRows([row, row with { Extent = null }], [..solid, ..solid], 1, precision).Rows;
        var extent = placed[0].Extent!.Value;
        double[] expected = [100 - 4 * s, 50, 3, 100 + 10 * c, 50 + 10 * s + 4 * c, 8];
        Assert.That(new[] { extent.MinX, extent.MinY, extent.MinZ, extent.MaxX, extent.MaxY, extent.MaxZ }, Is.EqualTo(expected).Within(1e-9));
        Assert.That(extent.Contains(placed[0].Box), Is.True);
        Assert.That(placed[0].Box, Is.EqualTo(placed[1].Box), "the extent never widens the triangle bounds");
        Assert.That(placed[1].Extent, Is.Null);
    }

    [Test]
    public void LargeCoordinatesPreserveSubFloatOffsetsInTheIndexAndDistance() {
        const double x = 100_000.0001;
        var tree = Bvh<Triangle3>.Build(Box(new(x, 0, 0), new(x + 2, 2, 1)));
        var path = new SweepPath([new(99999.5, -1, 0.5), new(99999.5, 3, 0.5)], 1, 1, 0.001);
        var near = path.Nearest(0, tree, null, out _)!.Value;
        Assert.That(near.Gap, Is.EqualTo(0.0001).Within(1e-10));
        Assert.That(near.Point.X, Is.EqualTo(x));
        Assert.That(path.Nearest(0, tree, _ => false, out _), Is.Null);
        Assert.That(tree.FirstHitAlongRay(new(x - 0.00005, 1, 2), new(0, 0, -1), 3, null, out _, out _), Is.False);
    }
}
