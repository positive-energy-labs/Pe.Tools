using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Pins today's Sweep, Slice and Probe answers on one small fixed scene, so later waves can move or delete Space code and
///     show nothing changed. Values were read in Revit 2026 at 8599ca8800dd9d110c860f4432ace8f5de7fae74; they record what the
///     verbs answer, not what they should answer. Do not loosen a pin to make a refactor pass: explain the change instead.
/// </summary>
public sealed class SpaceVerbCharacterizationProofTests {
    [Test]
    public void Sweep_slice_and_probe_answer_as_recorded_on_a_fixed_scene(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            long lower, upper, shell, hollow, mirror;
            using (var transaction = new Transaction(doc, "Characterization scene")) {
                _ = transaction.Start();
                lower = Box(doc, new XYZ(0, 0, 0), new XYZ(2, 2, 1)).Id.Value();
                upper = Box(doc, new XYZ(0, 0, 4), new XYZ(2, 2, 5)).Id.Value();
                shell = OpenShell(doc).Id.Value();
                hollow = Box(doc, new XYZ(20, 0, 0), new XYZ(40, 20, 20)).Id.Value();
                mirror = ElementTransformUtils.MirrorElements(doc, [new ElementId(lower)],
                    Plane.CreateByNormalAndOrigin(XYZ.BasisX, new XYZ(-30, 0, 0)), true).Single().Value();
                _ = transaction.Commit();
            }

            var near = Verbs.Sweep(doc, [new XYZ(-2, 1, 1.75), new XYZ(4, 1, 1.75)], 1, 0.5, 1);
            var hit = Verbs.Sweep(doc, [new XYZ(-2, 1, 0.5), new XYZ(4, 1, 0.5)], 1, 0.5, 1);
            var shellNear = Verbs.Sweep(doc, [new XYZ(10.75, -2, 1), new XYZ(10.75, 4, 1)], 1, 0.5, 1);
            var shellHit = Verbs.Sweep(doc, [new XYZ(8, 1, 1), new XYZ(12, 1, 1)], 1, 0.5, 1);
            var mirrored = Verbs.Sweep(doc, [new XYZ(-64, 1, 1.75), new XYZ(-58, 1, 1.75)], 1, 0.5, 1);
            var enclosed = Verbs.Sweep(doc, [new XYZ(28, 10, 10), new XYZ(32, 10, 10)], 1, 1, 1);
            var empty = Verbs.Sweep(doc, [new XYZ(200, 200, 0), new XYZ(204, 200, 0)], 1, 1, 1);
            var slice = Verbs.Slice(doc, 0.25, 0.75, xyClip: new Aabb(-1, -1, 0, 1, 1, 0));
            var missed = Verbs.Slice(doc, 0.25, 0.75, xyClip: new Aabb(100, 100, 0, 101, 101, 0));
            var at = new XYZ(1, 1, 2.5);
            var obstruction = Verbs.Probe(doc, at);
            var heights = Verbs.Probe(doc, at, purpose: ProbePurpose.RoomHeights);
            var open = Verbs.Probe(doc, new XYZ(100, 100, 2.5));

            // Closed box: a 1 x 0.5 ft profile whose underside is 0.5 ft over the lower box top. The upper box is 2 ft over its top.
            AssertSegment(near.Segments.Single(), "NEAR", 0.5, lower);
            Assert.That(near.Segments.Single().ClosestPoint![2], Is.EqualTo(1).Within(1e-6), "Witness lies on the lower box top.");
            // A HIT gap is negative. Its witness was the box corner (2, 2, 1) in the recorded run; which point of an overlap is
            // reported depends on BVH traversal order (see SpaceScopedVerbProofTests), so the point is not pinned.
            AssertSegment(hit.Segments.Single(), "HIT", -0.447214, lower);
            Assert.That(near.Segments.Single().Nearest!.Kind, Is.EqualTo(PrimKind.Solid));

            // Open shell: one vertical face at x = 10.
            AssertSegment(shellNear.Segments.Single(), "NEAR", 0.25, shell);
            AssertSegment(shellHit.Segments.Single(), "HIT", -0.53033, shell);
            Assert.That(shellNear.Segments.Single().Nearest!.Kind, Is.EqualTo(PrimKind.Mesh), "An open shell ingests as a mesh, not a solid.");

            // The mirrored copy of the lower box lands at x -62..-60 and answers like the original.
            AssertSegment(mirrored.Segments.Single(), "NEAR", 0.5, mirror);

            // Enclosed: the profile sits at least 9.5 ft inside a solid 20 ft box, beyond clearance of every face. No surface witness, so
            // it stays UNKNOWN, never CLEAR (SpaceCoverageProofTests pins the same rule on its own fixture).
            AssertSegment(enclosed.Segments.Single(), "UNKNOWN", null, null);
            Assert.That(enclosed.Evidence.Coverage, Is.Empty);
            Assert.That(enclosed.Evidence.Acquisition.Select(a => (a.SubjectUniqueId, a.Outcome)),
                Is.EqualTo(new[] { (doc.GetElement(new ElementId(hollow)).UniqueId, AcquisitionOutcome.Acquired) }));

            // Empty region: nothing within reach, and the host is the only, loaded, source.
            AssertSegment(empty.Segments.Single(), "UNKNOWN", null, null);
            Assert.That(empty.Evidence.Acquisition, Is.Empty);
            Assert.That(empty.Evidence.Coverage, Is.Empty);
            Assert.That(empty.Evidence.Sources.Select(s => s.Availability), Is.EqualTo(new[] { SceneSourceState.Loaded }));

            // Slice: the lower box's four side faces in the band 0.25..0.75, flattened onto its perimeter.
            Assert.That(slice.Elements.Select(e => e.Handle.ElementId), Is.EqualTo(new[] { lower }));
            Assert.That(slice.Pieces, Is.EqualTo(8));
            // Each piece is one side triangle clipped to the band, so a vertical face flattens to a zero-area ring on its edge.
            Assert.That(slice.Elements.Single().Pieces, Is.EqualTo(new double[][] {
                [0.5, 0, 1.5, 0, 0, 0, 0, 0], [1.5, 0, 0.5, 0, 2, 0, 2, 0], [2, 0.5, 2, 1.5, 2, 0, 2, 0], [2, 1.5, 2, 0.5, 2, 2, 2, 2],
                [1.5, 2, 0.5, 2, 2, 2, 2, 2], [0.5, 2, 1.5, 2, 0, 2, 0, 2], [0, 1.5, 0, 0.5, 0, 2, 0, 2], [0, 0.5, 0, 1.5, 0, 0, 0, 0]
            }).Within(1e-9));
            var points = slice.Elements.Single().Pieces.SelectMany(p => Enumerable.Range(0, p.Length / 2).Select(i => (X: p[2 * i], Y: p[(2 * i) + 1]))).ToList();
            Assert.That(points.All(p => OnPerimeter(p.X) || OnPerimeter(p.Y)), Is.True, "Every vertex lies on the box perimeter.");
            // xyClip rejects without cutting: the clip ends at x = y = 1, yet the surviving pieces still reach x = y = 2.
            Assert.That((points.Min(p => p.X), points.Min(p => p.Y), points.Max(p => p.X), points.Max(p => p.Y)), Is.EqualTo((0.0, 0.0, 2.0, 2.0)));
            Assert.That(missed.Elements, Is.Empty, "A clip that misses every element answers nothing.");

            // Probe between the boxes.
            Assert.That((obstruction.Purpose, obstruction.Floor!.Handle.ElementId, obstruction.Floor.Z, obstruction.Floor.DistanceFt), Is.EqualTo((ProbePurpose.Obstructions, lower, 1.0, 1.5)));
            Assert.That((obstruction.Ceiling!.Handle.ElementId, obstruction.Ceiling.Z, obstruction.Ceiling.DistanceFt), Is.EqualTo((upper, 4.0, 1.5)));
            // Room heights skip the lower box top: z = 1 is more than 0.5 ft above Level 1 (z = 0), so the floor is its bottom face.
            Assert.That((heights.Purpose, heights.Floor!.Handle.ElementId, heights.Floor.Z, heights.Floor.DistanceFt), Is.EqualTo((ProbePurpose.RoomHeights, lower, 0.0, 2.5)));
            Assert.That((heights.Ceiling!.Handle.ElementId, heights.Ceiling.Z, heights.Ceiling.DistanceFt), Is.EqualTo((upper, 4.0, 1.5)));
            Assert.That(new[] { obstruction, heights }.SelectMany(p => p.Evidence.Coverage), Is.Empty);
            Assert.That((open.Floor, open.Ceiling), Is.EqualTo(((ProbeHit?)null, (ProbeHit?)null)), "Nothing under or over: null, not a guessed elevation.");
        } finally { doc.Close(false); }
    }

    private static bool OnPerimeter(double v) => Math.Abs(v) < 1e-6 || Math.Abs(v - 2) < 1e-6;

    private static void AssertSegment(SweepSegment segment, string verdict, double? gap, long? nearest) => Assert.Multiple(() => {
        Assert.That(segment.Verdict, Is.EqualTo(verdict));
        if (gap is null) Assert.That(segment.MinGapFt, Is.Null);
        else Assert.That(segment.MinGapFt, Is.EqualTo(gap.Value).Within(1e-9));
        Assert.That(segment.Nearest?.ElementId, Is.EqualTo(nearest));
        Assert.That(segment.SurfaceObservation, Is.EqualTo(nearest is null ? "none-observed" : "observed"));
        Assert.That(segment.ClearanceReason, Is.EqualTo("containment-unsupported"));
    });

    private static DirectShape Box(Document document, XYZ min, XYZ max) {
        using var loop = new CurveLoop();
        XYZ[] points = [new(min.X, min.Y, min.Z), new(max.X, min.Y, min.Z), new(max.X, max.Y, min.Z), new(min.X, max.Y, min.Z)];
        for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, max.Z - min.Z);
        var shape = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
        shape.SetShape([solid]);
        return shape;
    }

    /// <summary>A single 2 x 2 ft vertical face at x = 10, y 0..2, z 0..2: an open shell with no inside.</summary>
    private static DirectShape OpenShell(Document document) {
        var builder = new TessellatedShapeBuilder { Target = TessellatedShapeBuilderTarget.Mesh, Fallback = TessellatedShapeBuilderFallback.Salvage };
        builder.OpenConnectedFaceSet(false);
        builder.AddFace(new TessellatedFace([new XYZ(10, 0, 0), new XYZ(10, 2, 0), new XYZ(10, 2, 2), new XYZ(10, 0, 2)], ElementId.InvalidElementId));
        builder.CloseConnectedFaceSet();
        builder.Build();
        var shape = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
        shape.SetShape(builder.GetBuildResult().GetGeometricalObjects());
        return shape;
    }
}
