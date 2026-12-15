using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

public sealed class SpaceGeometryTests {
    private static Triangle3[] Box(Vec3 min, Vec3 max, int prim = 0) {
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

    [Test]
    public void TranslatedDoubleWallProjectsToAnExactInterval() {
        var wall = new Triangle3(new(1024, 1024, 0), new(1034, 1029, 0), new(1028, 1026, 10));
        var ring = HorizontalSlice.ClipToSlab(wall, 2, 8)!;
        var points = Enumerable.Range(0, ring.Length / 2).Select(i => new Vec3(ring[2 * i], ring[2 * i + 1], 0)).ToArray();
        var start = points.MinBy(p => p.X);
        var end = points.MaxBy(p => p.X);
        Assert.That(points.Select(p => (end - start).Cross(p - start).Z), Is.All.EqualTo(0));
        Assert.That((start.X, end.X), Is.EqualTo((1024.8, 1032.8)));
    }

    [Test]
    public void ReflectionsPreserveOutwardWindingAndTwoReflectionsRestoreTheMesh() {
        var frame = new Frame3(new(-60, 0, 0), new(-1, 0, 0), new(0, 1, 0), Vec3.UnitZ);
        var faces = Box(default, new(2, 2, 1), 7);
        var mirrored = faces.Select(frame.Place).ToArray();
        var center = new Vec3(-61, 1, 0.5);
        Assert.That(mirrored.All(t => (t.B - t.A).Cross(t.C - t.A).Dot(t.A - center) > 0), Is.True);
        Assert.That(mirrored.Select(frame.Place), Is.EqualTo(faces));
        Assert.That(ClosedSolid.Classify(mirrored, center, PrimKind.Solid, true), Is.EqualTo(Containment.Inside));
        var fit = TriangleBox.Fit(mirrored, () => { });
        Assert.That(fit!.Bounds(), Is.EqualTo(new Aabb(-62, 0, 0, -60, 2, 1)));
        var path = new SweepPath([new(-64, 1, 1.75), new(-58, 1, 1.75)], 1, 0.5, 1);
        var near = path.Nearest(0, Bvh<Triangle3>.Build(mirrored), null, out _)!.Value;
        Assert.That((near.Verdict, near.Gap, near.Point.Z, near.Prim), Is.EqualTo(("NEAR", 0.5, 1d, 7)));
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
