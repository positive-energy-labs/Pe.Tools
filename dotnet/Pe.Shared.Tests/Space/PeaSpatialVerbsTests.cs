using System.Numerics;
using Pe.Revit.DocumentData.AgentContext;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Space;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.Tests.Space;

[TestFixture]
public sealed class PeaSpatialVerbsTests {
    private static readonly double[] IdentityMatrix = [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
    ];

    [Test]
    public void SpatialEvidenceSummaryEliminates180KbSpillOnThousandElements() {
        var hostPlacement = new Placement("doc-host", null);
        var linkPlacement = new Placement("doc-host", "link-arch-uid");
        var sources = new[] {
            new SourceObservation(hostPlacement, "doc-host", new SourceRevision(RevisionKind.Observed, 42, "v1", null), IdentityMatrix, SceneSourceState.Loaded),
            new SourceObservation(linkPlacement, "doc-arch", new SourceRevision(RevisionKind.Observed, 12, "v2", null), IdentityMatrix, SceneSourceState.Loaded),
        };

        var acquisitions = new List<Acquisition>(1000);
        var gaps = new List<CoverageGap>();
        for (var i = 0; i < 1000; i++) {
            var placement = (i & 1) == 0 ? hostPlacement : linkPlacement;
            var outcome = (i % 25) switch {
                0 => AcquisitionOutcome.Failed,
                1 => AcquisitionOutcome.Partial,
                2 => AcquisitionOutcome.Empty,
                3 => AcquisitionOutcome.OutsideScope,
                _ => AcquisitionOutcome.Acquired,
            };
            acquisitions.Add(new Acquisition(placement, $"uid-{i:D6}-abcdef01-2345-6789-abcd-ef0123456789", outcome, AcquisitionReason.None));
            if (outcome is AcquisitionOutcome.Failed or AcquisitionOutcome.Partial) {
                gaps.Add(new CoverageGap(placement, $"uid-{i:D6}-abcdef01-2345-6789-abcd-ef0123456789",
                    outcome == AcquisitionOutcome.Failed ? CoverageReason.FailedGeometry : CoverageReason.PartialGeometry, 1));
            }
        }

        var full = new SpatialEvidence(
            "doc-host", 42, new DateTime(2026, 12, 14, 0, 0, 0, DateTimeKind.Utc), SpatialEvidence.HostInternalFt,
            new Resolved([SourceKind.Host, SourceKind.RevitLink], ["Walls", "Ducts", "Structural Framing"], [PrimKind.Solid, PrimKind.Mesh], [], []),
            sources, acquisitions, gaps);

        var rawJson = SliceJson.SerializeCompact(full);
        var summarized = full.Summarize();
        var summaryJson = SliceJson.SerializeCompact(summarized);

        TestContext.Progress.WriteLine($"1000-element evidence: raw={rawJson.Length:N0} chars -> summarized={summaryJson.Length:N0} chars");
        Assert.That(rawJson.Length, Is.GreaterThan(100_000), "Unsummarized 1,000-element acquisition dump should exceed 100 KB.");
        Assert.That(summaryJson.Length, Is.LessThan(6_000), "Summarized evidence must stay well under the 6,000-char target.");

        Assert.Multiple(() => {
            Assert.That(summarized.Acquisition, Is.Empty);
            Assert.That(summarized.Sources, Has.Count.EqualTo(2), "Sources must remain visible in summarized evidence.");
            Assert.That(summarized.Coverage, Has.Count.EqualTo(SpatialEvidence.DefaultMaxSummaryGaps));
            Assert.That(summarized.Summary.AcquisitionTruncated, Is.True);
            Assert.That(summarized.Summary.Complete, Is.False);
            Assert.That(summarized.Summary.Acquisition.Acquired, Is.EqualTo(840));
            Assert.That(summarized.Summary.Acquisition.Failed, Is.EqualTo(40));
            Assert.That(summarized.Summary.Acquisition.Partial, Is.EqualTo(40));
            Assert.That(summarized.Summary.Acquisition.Empty, Is.EqualTo(40));
            Assert.That(summarized.Summary.Acquisition.OutsideScope, Is.EqualTo(40));
            Assert.That(summarized.Summary.Coverage.TotalGaps, Is.EqualTo(80));
            Assert.That(summarized.Summary.Coverage.OmittedGaps, Is.EqualTo(80 - SpatialEvidence.DefaultMaxSummaryGaps));
            Assert.That(summarized.Summary.Coverage.FailedGeometry, Is.EqualTo(40));
            Assert.That(summarized.Summary.Coverage.PartialGeometry, Is.EqualTo(40));
        });

        // SpaceOps.ProjectEvidence respects includeFull opt-in and attaches a compact cache ref when summarizing.
        var cacheDir = Directory.CreateTempSubdirectory("pe-space-evidence-test-").FullName;
        try {
            var projected = SpaceOps.ProjectEvidence(full, includeFull: false, cacheDir);
            Assert.That(projected.Acquisition, Is.Empty);
            Assert.That(projected.Summary.FullEvidenceRef, Does.StartWith("space-evidence/"));
            var fileId = projected.Summary.FullEvidenceRef!["space-evidence/".Length..];
            Assert.That(File.Exists(Path.Combine(cacheDir, fileId + ".json")), Is.True);
            var optIn = SpaceOps.ProjectEvidence(full, includeFull: true, cacheDir);
            Assert.That(optIn.Acquisition, Has.Count.EqualTo(1000));
        } finally {
            Directory.Delete(cacheDir, true);
        }
    }

    [Test]
    public void MultiWitnessSweepReturnsAllDistinctCollidingAndNearElementsOrderedNearestFirst() {
        var elements = new[] {
            MakeBoxElement(101, "Walls", 2, -1, 0, 3, 1, 10),                // HIT (center passes through)
            MakeBoxElement(102, "Structural Framing", 6, -1, 0, 7, 1, 10),   // HIT
            MakeBoxElement(103, "Pipes", 10, -1, 0, 11, 1, 10),              // HIT
            MakeBoxElement(104, "Ducts", 4, 1.0, 4.5, 5, 2.0, 5.5),          // NEAR (+0.5 ft gap in Y)
            MakeBoxElement(105, "Cable Trays", 8, 1.3, 4.5, 9, 2.3, 5.5),    // NEAR (+0.8 ft gap in Y)
        };
        var source = BuildSource(elements);
        var evidence = CompleteEvidence();

        var answer = Verbs.SweepCore(
            [source], evidence, [(0, 0, 5), (14, 0, 5)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.5, Filter.Default, maxWitnesses: 8);

        var seg = answer.Segments.Single();
        Assert.Multiple(() => {
            Assert.That(seg.Verdict, Is.EqualTo("HIT"));
            Assert.That(seg.TotalWitnesses, Is.EqualTo(5));
            Assert.That(seg.Witnesses, Is.Not.Null);
            Assert.That(seg.Witnesses!, Has.Count.EqualTo(5));
            Assert.That(seg.Witnesses!.Select(w => w.Handle.ElementId), Is.EquivalentTo(new long[] { 101, 102, 103, 104, 105 }));
            Assert.That(seg.Witnesses!.Count(w => w.Relation == "HIT"), Is.EqualTo(3));
            Assert.That(seg.Witnesses!.Count(w => w.Relation == "NEAR"), Is.EqualTo(2));
            // Verify nearest-first ordering and Z-spans.
            for (var i = 1; i < seg.Witnesses!.Count; i++)
                Assert.That(seg.Witnesses![i].DistanceFt, Is.GreaterThanOrEqualTo(seg.Witnesses![i - 1].DistanceFt));
            var pipeWitness = seg.Witnesses!.Single(w => w.Handle.ElementId == 103);
            Assert.That(pipeWitness.Category, Is.EqualTo("Pipes"));
            Assert.That(pipeWitness.ZSpanFt, Is.EqualTo(new[] { 0.0, 10.0 }));
            var ductWitness = seg.Witnesses!.Single(w => w.Handle.ElementId == 104);
            Assert.That(ductWitness.DistanceFt, Is.EqualTo(0.5).Within(1e-4));
        });

        // Verify maxWitnesses cap preserves TotalWitnesses honesty counter.
        var capped = Verbs.SweepCore(
            [source], evidence, [(0, 0, 5), (14, 0, 5)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.5, Filter.Default, maxWitnesses: 3);
        Assert.That(capped.Segments.Single().Witnesses!, Has.Count.EqualTo(3));
        Assert.That(capped.Segments.Single().TotalWitnesses, Is.EqualTo(5));
    }

    [Test]
    public void SweepClosedManifoldContainmentCertifiesClearAndNeverFalselyClears() {
        var cube = MakeBoxElement(201, "Generic Models", 0, 0, 0, 20, 20, 20);
        var closedSource = BuildSource([cube]);
        var complete = CompleteEvidence();

        // 1. Box wholly inside closed 20x20x20 cube (all walls 8+ ft away, beyond 1 ft clearance) -> HIT / INSIDE, NEVER CLEAR!
        var insideDeep = Verbs.SweepCore(
            [closedSource], complete, [(8, 10, 10), (12, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default);
        var deepSeg = insideDeep.Segments.Single();
        Assert.Multiple(() => {
            Assert.That(deepSeg.Verdict, Is.EqualTo("HIT"));
            Assert.That(deepSeg.ClearanceReason, Is.EqualTo("inside-solid"));
            Assert.That(deepSeg.SurfaceObservation, Is.EqualTo("contained"));
            Assert.That(deepSeg.MinGapFt, Is.LessThan(0));
            Assert.That(deepSeg.Nearest!.ElementId, Is.EqualTo(201));
            Assert.That(deepSeg.Witnesses!.Single().Relation, Is.EqualTo("INSIDE"));
        });

        // 2. Box wholly inside closed cube where wall is closer than clearanceFt -> STILL HIT / INSIDE (never downgraded to NEAR)!
        var smallCube = MakeBoxElement(202, "Generic Models", 0, 0, 0, 4, 4, 4);
        var insideNearWall = Verbs.SweepCore(
            [BuildSource([smallCube])], complete, [(1.5, 2, 2), (2.5, 2, 2)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 2.0, Filter.Default);
        Assert.That(insideNearWall.Segments.Single().Verdict, Is.EqualTo("HIT"));
        Assert.That(insideNearWall.Segments.Single().Witnesses!.Single().Relation, Is.EqualTo("INSIDE"));

        // 3. Box outside closed cube with complete coverage -> CLEAR with exact minClearanceFt and nearest-miss witness!
        // Sweep OBB spans x:[24,28], y:[9.5,10.5], z:[9.5,10.5]; nearest face of cube [0,20]^3 is at x=20 -> exact distance = 4.0 ft!
        var outside = Verbs.SweepCore(
            [closedSource], complete, [(24, 10, 10), (28, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default);
        var clearSeg = outside.Segments.Single();
        Assert.Multiple(() => {
            Assert.That(clearSeg.Verdict, Is.EqualTo("CLEAR"));
            Assert.That(clearSeg.ClearanceReason, Is.EqualTo("certified-clear"));
            Assert.That(clearSeg.MinClearanceFt, Is.EqualTo(4.0).Within(1e-4));
            Assert.That(clearSeg.Nearest!.ElementId, Is.EqualTo(201));
            Assert.That(clearSeg.SurfaceObservation, Is.EqualTo("nearest-miss"));
        });

        // 4. Open / non-manifold 5-sided box (missing top face at z=20) enclosing sweep -> honest UNKNOWN ("non-manifold-enclosure")!
        var openBox = MakeOpenBoxElement(203, "Generic Models", 0, 0, 0, 20, 20, 20);
        var openAnswer = Verbs.SweepCore(
            [BuildSource([openBox])], complete, [(8, 10, 10), (12, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default);
        var openSeg = openAnswer.Segments.Single();
        Assert.Multiple(() => {
            Assert.That(openSeg.Verdict, Is.EqualTo("UNKNOWN"));
            Assert.That(openSeg.ClearanceReason, Is.EqualTo("non-manifold-enclosure"));
            Assert.That(openSeg.MinClearanceFt, Is.Null);
        });

        // 5. Box outside closed cube with an UNLOADED link -> honest UNKNOWN ("incomplete-coverage")!
        var unloadedEvidence = IncompleteEvidenceUnloadedLink();
        var unloadedAnswer = Verbs.SweepCore(
            [closedSource], unloadedEvidence, [(24, 10, 10), (28, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default);
        var unloadedSeg = unloadedAnswer.Segments.Single();
        Assert.Multiple(() => {
            Assert.That(unloadedSeg.Verdict, Is.EqualTo("UNKNOWN"));
            Assert.That(unloadedSeg.ClearanceReason, Is.EqualTo("incomplete-coverage"));
            Assert.That(unloadedSeg.MinClearanceFt, Is.Null);
        });

        // 6. Non-convex L-shaped closed manifold: sweep inside AABB cutout (outside the physical L) -> CLEAR!
        var lShape = MakeLShapeClosedElement(204, "Walls");
        var lSweep = Verbs.SweepCore(
            [BuildSource([lShape])], complete, [(14, 15, 5), (16, 15, 5)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default);
        Assert.That(lSweep.Segments.Single().Verdict, Is.EqualTo("CLEAR"));
        Assert.That(lSweep.Segments.Single().MinClearanceFt, Is.GreaterThanOrEqualTo(3.5));
    }

    [Test]
    public void MergedSliceFootprintsReduces500SliversOf5ElementsTo5CleanFootprintsUnder2Kb() {
        var sliceElements = new List<SliceElement>(5);
        var zSpans = new Dictionary<(string, long, long?), double[]>();

        // 5 elements, each composed of 100 clipped triangles (500 total slivers), including a 100-triangle circular column.
        for (var e = 0; e < 5; e++) {
            var pieces = new List<double[]>(100);
            var cx = e * 20.0;
            var cy = 10.0;
            if (e == 0) {
                // 100 radial pie-slice triangles forming a radius-3 ft circular column.
                const double R = 3.0;
                for (var k = 0; k < 100; k++) {
                    var a0 = (2.0 * Math.PI * k) / 100.0;
                    var a1 = (2.0 * Math.PI * (k + 1)) / 100.0;
                    pieces.Add([cx, cy, cx + (R * Math.Cos(a0)), cy + (R * Math.Sin(a0)), cx + (R * Math.Cos(a1)), cy + (R * Math.Sin(a1))]);
                }
            } else {
                // 100 subdivided triangles tiling a (2 + e) x 4 ft rectangle.
                var w = 2.0 + e;
                var h = 4.0;
                for (var k = 0; k < 50; k++) {
                    var x0 = cx + (w * k / 50.0);
                    var x1 = cx + (w * (k + 1) / 50.0);
                    pieces.Add([x0, cy, x1, cy, x1, cy + h]);
                    pieces.Add([x0, cy, x1, cy + h, x0, cy + h]);
                }
            }

            var handle = new Handle("doc-h", 1000 + e, $"u-{e}", null, e == 0 ? "Columns" : "Walls", PrimKind.Solid);
            sliceElements.Add(new SliceElement(handle, pieces));
            zSpans[("doc-h", 1000 + e, null)] = [0.0, 12.0];
        }

        var rawSlice = new SliceAnswer(
            CompleteEvidence().Summarize(),
            new Searched(1, 2, 5, 5, 0),
            sliceElements,
            500,
            4.2);

        var projected = SpaceView.ProjectSliceFootprints(rawSlice, maxElements: 16, zSpans);
        var rawJson = SliceJson.SerializeCompact(rawSlice);
        var footprintsJson = SliceJson.SerializeCompact(projected.Footprints!);
        var fullAnswerJson = SliceJson.SerializeCompact(projected);
        TestContext.Progress.WriteLine($"500 slivers ({rawJson.Length:N0} chars) -> 5 footprints={footprintsJson.Length:N0} chars, full answer={fullAnswerJson.Length:N0} chars");

        Assert.Multiple(() => {
            Assert.That(projected.Mode, Is.EqualTo("footprints"));
            Assert.That(projected.Elements, Is.Empty);
            Assert.That(projected.Footprints, Is.Not.Null);
            Assert.That(projected.Footprints!, Has.Count.EqualTo(5));
            Assert.That(projected.TotalElements, Is.EqualTo(5));
            Assert.That(projected.Total, Is.EqualTo(500));
            Assert.That(projected.Pieces, Is.EqualTo(500));
            Assert.That(projected.Truncated, Is.False);
            Assert.That(footprintsJson.Length, Is.LessThan(2_000), "5 clean footprints must serialize under 2 KB.");
            Assert.That(fullAnswerJson.Length, Is.LessThan(3_000), "Full SliceCapped footprint response with summarized evidence must stay well under 3 KB.");
            // Circular column hull must be simplified to <= 8 vertices (<= 16 coordinates).
            var col = projected.Footprints!.Single(f => f.Handle.ElementId == 1000);
            Assert.That(col.Hull.Length, Is.LessThanOrEqualTo(16));
            Assert.That(col.RawPieces, Is.EqualTo(100));
            Assert.That(col.AreaSqFt, Is.InRange(23.0, 29.0)); // 8-vertex octagon inside R=3 circle ~= 25.46
            Assert.That(col.ZSpanFt, Is.EqualTo(new[] { 0.0, 12.0 }));
            // Rectangular wall (e=4 -> 6 x 4 = 24 sq ft) has 4 hull vertices (8 coordinates).
            var bigWall = projected.Footprints!.Single(f => f.Handle.ElementId == 1004);
            Assert.That(bigWall.Hull.Length, Is.EqualTo(8));
            Assert.That(bigWall.AreaSqFt, Is.EqualTo(24.0).Within(0.05));
        });
    }

    [Test]
    public void BatchProbeEvaluatesPlenumHeadroomGridInOnePass() {
        var elements = new[] {
            // Floor slab: top at z=0
            MakeBoxElement(301, "Floors", 0, 0, -1, 20, 20, 0),
            // Suspended ceiling across whole room: soffit at z=9
            MakeBoxElement(302, "Ceilings", 0, 0, 9, 20, 20, 9.2),
            // Structural beam across whole room: underside at z=12
            MakeBoxElement(303, "Structural Framing", 0, 0, 12, 20, 20, 13.5),
            // MEP pipe over x in [0, 10]: underside at z=10.5
            MakeBoxElement(304, "Pipes", 0, 0, 10.5, 10, 20, 11.0),
        };
        var source = BuildSource(elements);
        var region = new Aabb(0, 0, 0, 30, 20, 15);
        var gridPts = Verbs.ExpandProbeGrid(region, new ProbeGridRequest(Z: 5.0, StepFt: 10.0, Box2D: [5, 5, 25, 15]));
        Assert.That(gridPts, Has.Count.EqualTo(6)); // x in {5, 15, 25} x y in {5, 15}

        var answer = Verbs.ProbeBatchCore(
            [source], CompleteEvidence().Summarize(), [0.0], gridPts, Filter.Default, maxDistanceFt: 50.0, ProbePurpose.Obstructions);

        var json = SliceJson.SerializeCompact(answer);
        TestContext.Progress.WriteLine($"6-point batch probe JSON: {json.Length:N0} chars");
        Assert.That(json.Length, Is.LessThan(6_000));
        Assert.That(answer.Samples, Is.Not.Null);
        Assert.That(answer.Samples!, Has.Count.EqualTo(6));

        // x=5: floor=0, ceiling=9, mep=10.5, structure=12 -> clearBandFt = 10.5 - 9 = 1.5 ft
        var underPipe = answer.Samples!.First(s => Math.Abs(s.At[0] - 5) < 0.01);
        Assert.Multiple(() => {
            Assert.That(underPipe.FloorZ, Is.EqualTo(0.0).Within(1e-4));
            Assert.That(underPipe.CeilingSoffitZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(underPipe.LowestMepZ, Is.EqualTo(10.5).Within(1e-4));
            Assert.That(underPipe.LowestStructureZ, Is.EqualTo(12.0).Within(1e-4));
            Assert.That(underPipe.ClearBandFt, Is.EqualTo(1.5).Within(1e-4));
        });

        // x=15: no pipe -> floor=0, ceiling=9, structure=12, mep=null -> clearBandFt = 12 - 9 = 3.0 ft
        var clearPlenum = answer.Samples!.First(s => Math.Abs(s.At[0] - 15) < 0.01);
        Assert.Multiple(() => {
            Assert.That(clearPlenum.FloorZ, Is.EqualTo(0.0).Within(1e-4));
            Assert.That(clearPlenum.CeilingSoffitZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(clearPlenum.LowestMepZ, Is.Null);
            Assert.That(clearPlenum.LowestStructureZ, Is.EqualTo(12.0).Within(1e-4));
            Assert.That(clearPlenum.ClearBandFt, Is.EqualTo(3.0).Within(1e-4));
        });

        // x=25: outside building -> honest nulls everywhere
        var outside = answer.Samples!.First(s => Math.Abs(s.At[0] - 25) < 0.01);
        Assert.Multiple(() => {
            Assert.That(outside.FloorZ, Is.Null);
            Assert.That(outside.CeilingSoffitZ, Is.Null);
            Assert.That(outside.LowestStructureZ, Is.Null);
            Assert.That(outside.LowestMepZ, Is.Null);
            Assert.That(outside.ClearBandFt, Is.Null);
        });
    }

    [Test]
    public void LensCategoriesKeepLinksVisibleByDefaultWithExplicitOptOut() {
        Assert.That(RevitViewImageExporter.Policy.DefaultHiddenKinds, Does.Not.Contain(HiddenKind.Links));
        Assert.That(RevitViewImageExporter.Policy.HiddenKinds(includeLinks: true), Does.Not.Contain(HiddenKind.Links));
        Assert.That(RevitViewImageExporter.Policy.HiddenKinds(includeLinks: false), Does.Contain(HiddenKind.Links));
    }

    [Test]
    public void SweepContainmentClosesAllManifoldParityRaySplitSeamContactAndVoidCounterexamples() {
        var complete = CompleteEvidence();

        // 1. Two overlapping enclosing closed cubes in ONE element -> HIT (INSIDE), NEVER CLEAR!
        //    (Odd-even parity canceled 2 overlapping shells to even = outside; winding number gives W = +2 > 0.5.)
        var overlappingTris = new List<Tri>();
        overlappingTris.AddRange(BoxTriangles(0, 0, 0, 20, 20, 20, includeTop: true));
        overlappingTris.AddRange(BoxTriangles(2, 2, 2, 22, 22, 22, includeTop: true));
        var overlappingElem = new ElementMesh(401, "Generic Models", new Aabb(0, 0, 0, 22, 22, 22), overlappingTris);
        var overlapSeg = Verbs.SweepCore(
            [BuildSource([overlappingElem])], complete, [(9, 11, 11), (13, 11, 11)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default).Segments.Single();
        Assert.Multiple(() => {
            Assert.That(overlapSeg.Verdict, Is.EqualTo("HIT"), "Two overlapping enclosing solids must report HIT, never parity-cancelled CLEAR.");
            Assert.That(overlapSeg.ClearanceReason, Is.EqualTo("inside-solid"));
            Assert.That(overlapSeg.Witnesses!.Single().Relation, Is.EqualTo("INSIDE"));
        });

        // 2. Two identical coincident enclosing shells in ONE element -> UNKNOWN (4-incident non-manifold edges), NEVER CLEAR!
        var coincidentTris = new List<Tri>();
        coincidentTris.AddRange(BoxTriangles(0, 0, 0, 20, 20, 20, includeTop: true));
        coincidentTris.AddRange(BoxTriangles(0, 0, 0, 20, 20, 20, includeTop: true));
        Assert.That(Verbs.IsClosedManifold(coincidentTris), Is.False, "4-incident edges from coincident shells must fail strict 2-manifold check.");
        var coincidentElem = new ElementMesh(402, "Generic Models", new Aabb(0, 0, 0, 20, 20, 20), coincidentTris);
        var coincidentSeg = Verbs.SweepCore(
            [BuildSource([coincidentElem])], complete, [(8, 10, 10), (12, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default).Segments.Single();
        Assert.Multiple(() => {
            Assert.That(coincidentSeg.Verdict, Is.EqualTo("UNKNOWN"));
            Assert.That(coincidentSeg.ClearanceReason, Is.EqualTo("non-manifold-enclosure"));
        });

        // 3. Closed cube with vertices placed directly along all 5 old ray directions from center (10,10,10) -> HIT (INSIDE), NEVER CLEAR!
        var rayAdversarialCube = MakeCubeWithVerticesOnOldRayDirections(403, "Generic Models", 0, 20, 10, 10, 10);
        Assert.That(Verbs.IsClosedManifold(rayAdversarialCube.Tris), Is.True, "Subdivided adversarial cube must remain a strict 2-manifold.");
        var rayAdvSeg = Verbs.SweepCore(
            [BuildSource([rayAdversarialCube])], complete, [(8, 10, 10), (12, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default).Segments.Single();
        Assert.Multiple(() => {
            Assert.That(rayAdvSeg.Verdict, Is.EqualTo("HIT"), "Van Oosterom-Strackee winding number must have zero ray-grazing degeneracy.");
            Assert.That(rayAdvSeg.ClearanceReason, Is.EqualTo("inside-solid"));
            Assert.That(rayAdvSeg.Witnesses!.Single().Relation, Is.EqualTo("INSIDE"));
        });

        // 4. Closed cube split across 6 separate face PrimRows (no single row AABB contains center (10,10,10)) -> HIT (INSIDE), NEVER CLEAR!
        var splitCubeSource = BuildSixFaceRowCubeSource(404, "Generic Models", 0, 0, 0, 20, 20, 20);
        var splitSeg = Verbs.SweepCore(
            [splitCubeSource], complete, [(8, 10, 10), (12, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default).Segments.Single();
        Assert.Multiple(() => {
            Assert.That(splitSeg.Verdict, Is.EqualTo("HIT"), "Element split across 6 flat face PrimRows must still be recognized via union AABB.");
            Assert.That(splitSeg.ClearanceReason, Is.EqualTo("inside-solid"));
            Assert.That(splitSeg.Witnesses!.Single().Relation, Is.EqualTo("INSIDE"));
        });

        // 5. Cube with a 0.00002 ft (2e-5 ft) open seam -> UNKNOWN (non-manifold-enclosure), NEVER CLEAR!
        var seamTris = BoxTriangles(0, 0, 0, 20, 20, 20, includeTop: false);
        const float SeamedTopZ = 20.00002f;
        var s00 = new Vector3(0, 0, SeamedTopZ);
        var s10 = new Vector3(20, 0, SeamedTopZ);
        var s11 = new Vector3(20, 20, SeamedTopZ);
        var s01 = new Vector3(0, 20, SeamedTopZ);
        seamTris.Add(new Tri { A = s00, B = s10, C = s11 });
        seamTris.Add(new Tri { A = s00, B = s11, C = s01 });
        Assert.That(Verbs.IsClosedManifold(seamTris), Is.False, "0.00002 ft open seam must fail 1e-5 ft manifold vertex matching.");
        var seamElem = new ElementMesh(405, "Generic Models", new Aabb(0, 0, 0, 20, 20, SeamedTopZ), seamTris);
        var seamSeg = Verbs.SweepCore(
            [BuildSource([seamElem])], complete, [(8, 10, 10), (12, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default).Segments.Single();
        Assert.Multiple(() => {
            Assert.That(seamSeg.Verdict, Is.EqualTo("UNKNOWN"));
            Assert.That(seamSeg.ClearanceReason, Is.EqualTo("non-manifold-enclosure"));
        });

        // 6. Exact face contact (d == 0) with clearanceFt == 0 -> HIT (surface-hit), NEVER CLEAR!
        var touchCube = MakeBoxElement(406, "Walls", 0, 0, 0, 10, 10, 10);
        // Sweep box spans x:[10, 14], y:[4.5, 5.5], z:[4.5, 5.5] -> flush contact on x == 10 face.
        var contactSeg = Verbs.SweepCore(
            [BuildSource([touchCube])], complete, [(10, 5, 5), (14, 5, 5)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 0.0, Filter.Default).Segments.Single();
        Assert.Multiple(() => {
            Assert.That(contactSeg.Verdict, Is.EqualTo("HIT"), "Exact face contact (d == 0) with clearanceFt == 0 must be HIT, never CLEAR.");
            Assert.That(contactSeg.ClearanceReason, Is.EqualTo("surface-hit"));
            Assert.That(contactSeg.MinGapFt, Is.EqualTo(0.0).Within(1e-6));
            Assert.That(contactSeg.Witnesses!.Single().Relation, Is.EqualTo("HIT"));
        });

        // 7. Multi-shell with negative-volume inner shell: HIT inside solid wall, honest UNKNOWN inside cavity
        //    (never certifies CLEAR when multi-shell negative-volume nesting lacks per-solid identity).
        var hollowTris = new List<Tri>();
        hollowTris.AddRange(BoxTriangles(0, 0, 0, 20, 20, 20, includeTop: true));
        hollowTris.AddRange(InvertTriangles(BoxTriangles(5, 5, 5, 15, 15, 15, includeTop: true)));
        Assert.That(Verbs.IsClosedManifold(hollowTris), Is.True);
        var hollowSource = BuildSource([new ElementMesh(407, "Generic Models", new Aabb(0, 0, 0, 20, 20, 20), hollowTris)]);
        var inVoidSeg = Verbs.SweepCore(
            [hollowSource], complete, [(9, 10, 10), (11, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default).Segments.Single();
        var inWallSeg = Verbs.SweepCore(
            [hollowSource], complete, [(1.5, 10, 10), (3.5, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 0.5, Filter.Default).Segments.Single();
        Assert.Multiple(() => {
            Assert.That(inVoidSeg.Verdict, Is.EqualTo("UNKNOWN"), "Ambiguous negative-volume inner shell in multi-shell soup must report honest UNKNOWN, never false CLEAR.");
            Assert.That(inVoidSeg.ClearanceReason, Is.EqualTo("non-manifold-enclosure"));
            Assert.That(inWallSeg.Verdict, Is.EqualTo("HIT"), "Sweep inside solid wall between outer shell and void must report HIT.");
            Assert.That(inWallSeg.ClearanceReason, Is.EqualTo("inside-solid"));
        });

        // 7b. R2-V4 counterexample: L-prism + overlapping inverted box at (9,9,5) MUST NOT cancel into CLEAR!
        var lPlusInvTris = new List<Tri>();
        lPlusInvTris.AddRange(MakeLShapeClosedElement(409, "Generic Models").Tris);
        lPlusInvTris.AddRange(InvertTriangles(BoxTriangles(8, 8, 2, 14, 14, 8, includeTop: true)));
        Assert.That(Verbs.EvaluateContainment(9, 9, 5, lPlusInvTris), Is.EqualTo(Verbs.ContainmentResult.Indeterminate),
            "Overlapping L-prism and inverted box must be Indeterminate, never Outside/CLEAR.");

        // 7c. R2-V4 counterexample: Doubly-reversed hollow cube at cavity MUST NOT report Inside or CLEAR!
        var revHollowTris = new List<Tri>();
        revHollowTris.AddRange(InvertTriangles(BoxTriangles(0, 0, 0, 20, 20, 20, includeTop: true)));
        revHollowTris.AddRange(BoxTriangles(5, 5, 5, 15, 15, 15, includeTop: true));
        Assert.That(Verbs.EvaluateContainment(10, 10, 10, revHollowTris), Is.EqualTo(Verbs.ContainmentResult.Indeterminate),
            "Doubly-reversed hollow cube at cavity must be Indeterminate.");

        // 8. Standalone inverted closed solid (negative volume, no enclosing outer shell) -> HIT (INSIDE), NEVER CLEAR!
        var invertedCube = new ElementMesh(408, "Generic Models", new Aabb(0, 0, 0, 20, 20, 20),
            InvertTriangles(BoxTriangles(0, 0, 0, 20, 20, 20, includeTop: true)));
        var invertedSeg = Verbs.SweepCore(
            [BuildSource([invertedCube])], complete, [(8, 10, 10), (12, 10, 10)],
            widthFt: 1.0, heightFt: 1.0, clearanceFt: 1.0, Filter.Default).Segments.Single();
        Assert.That(invertedSeg.Verdict, Is.EqualTo("HIT"));
        Assert.That(invertedSeg.ClearanceReason, Is.EqualTo("inside-solid"));
    }

    [Test]
    public void CoverageCompletenessAndSparseReachRefuseStaleOrPartialClaims() {
        var host = new Placement("doc-host", null);
        var complete = CompleteEvidence();
        Assert.That(complete.HasCompleteCoverage(), Is.True);

        // Failed / Deferred / Partial / Approximate acquisition WITHOUT Coverage gaps -> NOT complete!
        foreach (var badOutcome in new[] { AcquisitionOutcome.Failed, AcquisitionOutcome.Deferred, AcquisitionOutcome.Partial, AcquisitionOutcome.Approximate }) {
            var bad = complete with {
                Acquisition = [new Acquisition(host, "uid-1", badOutcome, AcquisitionReason.GeometryRead)],
                Coverage = [],
            };
            Assert.That(bad.HasCompleteCoverage(), Is.False, $"{badOutcome} acquisition without CoverageGap must fail HasCompleteCoverage.");
            Assert.That(bad.Summary.Complete, Is.False, $"{badOutcome} acquisition must mark Summary.Complete false.");
            Assert.That(bad.Summarize().HasCompleteCoverage(), Is.False, $"Summarized {badOutcome} acquisition must remain incomplete.");
        }

        // AcquisitionRequested == false -> NOT complete!
        var statusOnly = complete with { Resolved = complete.Resolved with { AcquisitionRequested = false } };
        Assert.That(statusOnly.HasCompleteCoverage(), Is.False);
        Assert.That(statusOnly.Summary.Complete, Is.False);

        // Summarized complete evidence mutated via `with { Coverage = [gap] }` -> MUST return false (no stale _summary trust)!
        var summarized = complete.Summarize();
        Assert.That(summarized.HasCompleteCoverage(), Is.True);
        var mutatedWithGap = summarized with {
            Coverage = [new CoverageGap(host, "uid-1", CoverageReason.FailedGeometry, 1)],
        };
        Assert.That(mutatedWithGap.HasCompleteCoverage(), Is.False, "Mutating a summarized copy via `with { Coverage = [gap] }` must never trust stale _summary.");
        Assert.That(mutatedWithGap.Summarize().HasCompleteCoverage(), Is.False);

        // Unsummarized evidence whose Summary was read then mutated via `with` must not carry stale cached _summary!
        _ = complete.Summary;
        var mutatedUnsummarized = complete with {
            Coverage = [new CoverageGap(host, "uid-2", CoverageReason.Deferred, 1)],
        };
        Assert.That(mutatedUnsummarized.HasCompleteCoverage(), Is.False);
        Assert.That(mutatedUnsummarized.Summary.Complete, Is.False);

        // Sparse World.Require: refuses empty reach and uncovered sparse reach, accepts covered reach.
        var bigScope = new Aabb(0, 0, 0, 100, 100, 100);
        var emptyReachWorld = new World("doc-host", 1, bigScope) { Reach = [] };
        Assert.Throws<ArgumentException>(() => emptyReachWorld.Require(new Aabb(1, 1, 1, 2, 2, 2)));

        var sparseReachWorld = new World("doc-host", 1, bigScope) {
            Reach = [[
                0, 0, 0, 10, 0, 0, 0, 10, 0, 10, 10, 0,
                0, 0, 10, 10, 0, 10, 0, 10, 10, 10, 10, 10,
            ]],
        };
        Assert.DoesNotThrow(() => sparseReachWorld.Require(new Aabb(1, 1, 1, 9, 9, 9)));
        Assert.Throws<ArgumentException>(() => sparseReachWorld.Require(new Aabb(50, 50, 50, 60, 60, 60)),
            "Question inside Scope but outside sparse Reach must be refused.");

        // Rotated narrow diagonal sparse reach (R2-V4 B011): corners along y=x from (0,0) to (10,10), half-width 1 ft.
        // Its host-axis AABB covers [0..10, 0..10], so (0.5, 9.5) is inside the host AABB yet outside the diagonal OBB!
        var d = 1.0 / Math.Sqrt(2.0);
        // 8 corners in (-,-,-),(-,-,+),(-,+,-),(-,+,+),(+,-,-),(+,-,+),(+,+,-),(+,+,+) layout:
        // origin = (0 - d, 0 + d, 0), along = (10, 10, 0), across = (2*d, -2*d, 0), up = (0, 0, 10)
        var diagCoords = new List<double>(24);
        foreach (var sx in new[] { 0.0, 1.0 })
            foreach (var sy in new[] { 0.0, 1.0 })
                foreach (var sz in new[] { 0.0, 1.0 }) {
                    diagCoords.Add((-d) + (sx * 10.0) + (sy * 2.0 * d));
                    diagCoords.Add((+d) + (sx * 10.0) - (sy * 2.0 * d));
                    diagCoords.Add(sz * 10.0);
                }
        var diagWorld = new World("doc-host", 1, new Aabb(-2, -2, 0, 12, 12, 10)) { Reach = [diagCoords] };
        Assert.DoesNotThrow(() => diagWorld.Require(new Aabb(4.5, 4.5, 1, 5.5, 5.5, 9)),
            "Box inside the diagonal OBB reach must be accepted.");
        Assert.Throws<ArgumentException>(() => diagWorld.Require(new Aabb(0.5, 8.5, 1, 1.5, 9.5, 9)),
            "Off-diagonal box inside host AABB yet outside rotated OBB reach must be refused.");

        // Vertical probe column sparse reach (1D degenerate axis-aligned box, det == 0): must accept the prepared column
        // and refuse an off-column point, matching Verbs.ProbeBatch(Document, points).
        var col = new Aabb(10, 20, -195, 10, 20, 205);
        var colCoords = new List<double>(24);
        foreach (var sx in new[] { col.MinX, col.MaxX })
            foreach (var sy in new[] { col.MinY, col.MaxY })
                foreach (var sz in new[] { col.MinZ, col.MaxZ }) {
                    colCoords.Add(sx); colCoords.Add(sy); colCoords.Add(sz);
                }
        var colWorld = new World("doc-host", 1, new Aabb(0, 0, -200, 30, 30, 210)) { Reach = [colCoords] };
        Assert.DoesNotThrow(() => colWorld.Require([col]),
            "Vertical probe column matching its own prepared sparse reach must be accepted.");
        Assert.Throws<ArgumentException>(() => colWorld.Require([new Aabb(11, 20, -195, 11, 20, 205)]),
            "Probe column shifted off the prepared column must be refused.");
    }

    [Test]
    public void ProbePlenumClearBandStrictlyUsesHitsAboveCeilingAndNeverFabricatesRoomHeight() {
        // Case 1: Floor at 0, ceiling at 9, structure at 12, pipe below ceiling at 8 AND pipe in plenum at 10 -> ClearBandFt == 1.0 (NOT 3.0!).
        var elements = new[] {
            MakeBoxElement(501, "Floors", 0, 0, -1, 20, 20, 0),
            MakeBoxElement(502, "Ceilings", 0, 0, 9, 20, 20, 9.2),
            MakeBoxElement(503, "Structural Framing", 0, 0, 12, 20, 20, 13.5),
            MakeBoxElement(504, "Pipes", 0, 0, 8.0, 20, 20, 8.5),   // below ceiling
            MakeBoxElement(505, "Pipes", 0, 0, 10.0, 20, 20, 10.5), // inside plenum
        };
        var answer = Verbs.ProbeBatchCore(
            [BuildSource(elements)], CompleteEvidence().Summarize(), [0.0], [(10, 10, 5)],
            Filter.Default, maxDistanceFt: 50.0, ProbePurpose.Obstructions);
        var sample = answer.Samples!.Single();
        Assert.Multiple(() => {
            Assert.That(sample.CeilingSoffitZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(sample.LowestStructureZ, Is.EqualTo(12.0).Within(1e-4));
            Assert.That(sample.LowestMepZ, Is.EqualTo(10.0).Within(1e-4));
            Assert.That(sample.ClearBandFt, Is.EqualTo(1.0).Within(1e-4), "Plenum pipe at 10 ft above ceiling at 9 ft must yield ClearBandFt == 1.0, not 3.0.");
        });

        // Case 2: Floor at 0, ceiling at 9, pipe below ceiling at 8, NO structure/MEP above ceiling -> ClearBandFt == null (NOT room height 9.0!).
        var noUpperElements = new[] {
            MakeBoxElement(506, "Floors", 0, 0, -1, 20, 20, 0),
            MakeBoxElement(507, "Ceilings", 0, 0, 9, 20, 20, 9.2),
            MakeBoxElement(508, "Pipes", 0, 0, 8.0, 20, 20, 8.5),
        };
        var noUpperSample = Verbs.ProbeBatchCore(
            [BuildSource(noUpperElements)], CompleteEvidence().Summarize(), [0.0], [(10, 10, 5)],
            Filter.Default, maxDistanceFt: 50.0, ProbePurpose.Obstructions).Samples!.Single();
        Assert.Multiple(() => {
            Assert.That(noUpperSample.CeilingSoffitZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(noUpperSample.LowestStructureZ, Is.Null);
            Assert.That(noUpperSample.LowestMepZ, Is.Null);
            Assert.That(noUpperSample.ClearBandFt, Is.Null, "Unobserved upper plenum boundary must yield ClearBandFt == null.");
        });

        // Case 3: No ceiling at all (floor at 0, structure at 12) -> ClearBandFt == null!
        var noCeilingElements = new[] {
            MakeBoxElement(509, "Floors", 0, 0, -1, 20, 20, 0),
            MakeBoxElement(510, "Structural Framing", 0, 0, 12, 20, 20, 13.5),
        };
        var noCeilingSample = Verbs.ProbeBatchCore(
            [BuildSource(noCeilingElements)], CompleteEvidence().Summarize(), [0.0], [(10, 10, 5)],
            Filter.Default, maxDistanceFt: 50.0, ProbePurpose.Obstructions).Samples!.Single();
        Assert.That(noCeilingSample.CeilingSoffitZ, Is.Null);
        Assert.That(noCeilingSample.ClearBandFt, Is.Null);

        // Case 4 (R2-V4 B013): Duct occupying 8..10 ft straddles the 9 ft ceiling -> ClearBandFt MUST be 0.0 (NOT 1.0 from top exit surface!).
        var straddleElements = new[] {
            MakeBoxElement(511, "Floors", 0, 0, -1, 20, 20, 0),
            MakeBoxElement(512, "Ceilings", 0, 0, 9, 20, 20, 9.2),
            MakeBoxElement(513, "Structural Framing", 0, 0, 12, 20, 20, 13.5),
            MakeBoxElement(514, "Ducts", 0, 0, 8.0, 20, 20, 10.0), // straddles ceiling!
        };
        var straddleSample = Verbs.ProbeBatchCore(
            [BuildSource(straddleElements)], CompleteEvidence().Summarize(), [0.0], [(10, 10, 5)],
            Filter.Default, maxDistanceFt: 50.0, ProbePurpose.Obstructions).Samples!.Single();
        Assert.Multiple(() => {
            Assert.That(straddleSample.CeilingSoffitZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(straddleSample.LowestMepZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(straddleSample.ClearBandFt, Is.EqualTo(0.0).Within(1e-4), "Duct straddling 8..10 ft across 9 ft ceiling must yield 0.0 ft clear plenum, not 1.0 ft.");
        });

        // Case 5 (R3-V4 B013): Probe origin at 8.5 ft INSIDE the 8..10 ft duct straddling the 9 ft ceiling -> MUST still yield ClearBandFt == 0.0!
        var insideOriginSample = Verbs.ProbeBatchCore(
            [BuildSource(straddleElements)], CompleteEvidence().Summarize(), [0.0], [(10, 10, 8.5)],
            Filter.Default, maxDistanceFt: 50.0, ProbePurpose.Obstructions).Samples!.Single();
        Assert.Multiple(() => {
            Assert.That(insideOriginSample.CeilingSoffitZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(insideOriginSample.LowestMepZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(insideOriginSample.ClearBandFt, Is.EqualTo(0.0).Within(1e-4), "Origin inside ceiling-straddling duct must still report 0.0 ft clear plenum.");
        });

        // Case 6 (R3-V4 B013): Single multi-solid MEP element with two DISCONNECTED boxes [7..8] below ceiling and [10..11] above ceiling -> ClearBandFt == 1.0 (NOT 0.0)!
        var twoSolidTris = new List<Tri>();
        twoSolidTris.AddRange(BoxTriangles(0, 0, 7.0f, 20, 20, 8.0f, includeTop: true));
        twoSolidTris.AddRange(BoxTriangles(0, 0, 10.0f, 20, 20, 11.0f, includeTop: true));
        var disconnectedElements = new[] {
            MakeBoxElement(515, "Floors", 0, 0, -1, 20, 20, 0),
            MakeBoxElement(516, "Ceilings", 0, 0, 9, 20, 20, 9.2),
            MakeBoxElement(517, "Structural Framing", 0, 0, 12, 20, 20, 13.5),
            new ElementMesh(518, "Ducts", new Aabb(0, 0, 7.0, 20, 20, 11.0), twoSolidTris),
        };
        var disconnectedSample = Verbs.ProbeBatchCore(
            [BuildSource(disconnectedElements)], CompleteEvidence().Summarize(), [0.0], [(10, 10, 5)],
            Filter.Default, maxDistanceFt: 50.0, ProbePurpose.Obstructions).Samples!.Single();
        Assert.Multiple(() => {
            Assert.That(disconnectedSample.CeilingSoffitZ, Is.EqualTo(9.0).Within(1e-4));
            Assert.That(disconnectedSample.LowestMepZ, Is.EqualTo(10.0).Within(1e-4));
            Assert.That(disconnectedSample.ClearBandFt, Is.EqualTo(1.0).Within(1e-4), "Disconnected solids [7..8] and [10..11] on one element must yield 1.0 ft clear plenum.");
        });
    }

    [Test]
    public void ConvexHull2DCollinearReturnsExtremesNotFirstTwoPoints() {
        var hull = SpaceView.ConvexHull2D([(0.0, 0.0), (1.0, 0.0), (10.0, 0.0)]);
        Assert.Multiple(() => {
            Assert.That(hull, Has.Count.EqualTo(2));
            Assert.That(hull[0], Is.EqualTo((0.0, 0.0)));
            Assert.That(hull[1], Is.EqualTo((10.0, 0.0)));
        });
    }

    [Test]
    public void SpaceOpsEvidenceDiskCacheCanonicalizesObservedAtAndCapsAt32Files() {
        var host = new Placement("doc-host", null);
        var cacheDir = Directory.CreateTempSubdirectory("pe-space-evidence-cap-").FullName;
        try {
            // Identical evidence with different ObservedAt timestamps must map to the exact same cache id.
            var evA = CompleteEvidence() with {
                ObservedAt = new DateTime(2026, 12, 14, 1, 0, 0, DateTimeKind.Utc),
                Acquisition = [new Acquisition(host, "uid-same", AcquisitionOutcome.Acquired, AcquisitionReason.None)],
            };
            var evB = evA with { ObservedAt = new DateTime(2026, 12, 14, 2, 30, 0, DateTimeKind.Utc) };
            var refA = SpaceOps.ProjectEvidence(evA, includeFull: false, cacheDir).Summary.FullEvidenceRef;
            var refB = SpaceOps.ProjectEvidence(evB, includeFull: false, cacheDir).Summary.FullEvidenceRef;
            Assert.That(refA, Is.Not.Null);
            Assert.That(refB, Is.EqualTo(refA), "Canonical ObservedAt hashing must deduplicate identical evidence across timestamps.");

            // Write 40 distinct evidences -> disk cache must stay bounded at <= 32 .json files.
            string? lastRef = null;
            for (var i = 0; i < 40; i++) {
                var ev = CompleteEvidence() with {
                    Revision = 100 + i,
                    Acquisition = [new Acquisition(host, $"uid-distinct-{i}", AcquisitionOutcome.Acquired, AcquisitionReason.None)],
                };
                lastRef = SpaceOps.ProjectEvidence(ev, includeFull: false, cacheDir).Summary.FullEvidenceRef;
            }

            var jsonFiles = Directory.GetFiles(cacheDir, "*.json");
            Assert.That(jsonFiles.Length, Is.LessThanOrEqualTo(32), "space-evidence disk cache must be capped at 32 newest .json files.");
            var lastId = lastRef!["space-evidence/".Length..];
            Assert.That(File.Exists(Path.Combine(cacheDir, lastId + ".json")), Is.True, "Most recently written evidence file must be retained.");
        } finally {
            Directory.Delete(cacheDir, true);
        }
    }

    // ---------- pure geometry test helpers ----------

    private static List<Tri> InvertTriangles(IReadOnlyList<Tri> tris) =>
        tris.Select(t => new Tri { A = t.A, B = t.C, C = t.B, Prim = t.Prim }).ToList();

    private static Verbs.ManagedSource BuildSixFaceRowCubeSource(
        long elementId, string category, float x0, float y0, float z0, float x1, float y1, float z1
    ) {
        var v000 = new Vector3(x0, y0, z0);
        var v100 = new Vector3(x1, y0, z0);
        var v110 = new Vector3(x1, y1, z0);
        var v010 = new Vector3(x0, y1, z0);
        var v001 = new Vector3(x0, y0, z1);
        var v101 = new Vector3(x1, y0, z1);
        var v111 = new Vector3(x1, y1, z1);
        var v011 = new Vector3(x0, y1, z1);

        var faces = new (Vector3 A, Vector3 B, Vector3 C, Vector3 D, Aabb Box)[] {
            (v000, v010, v110, v100, new Aabb(x0, y0, z0, x1, y1, z0)), // Bottom (flat in Z)
            (v000, v100, v101, v001, new Aabb(x0, y0, z0, x1, y0, z1)), // -Y (flat in Y)
            (v010, v011, v111, v110, new Aabb(x0, y1, z0, x1, y1, z1)), // +Y (flat in Y)
            (v000, v001, v011, v010, new Aabb(x0, y0, z0, x0, y1, z1)), // -X (flat in X)
            (v100, v110, v111, v101, new Aabb(x1, y0, z0, x1, y1, z1)), // +X (flat in X)
            (v001, v101, v111, v011, new Aabb(x0, y0, z1, x1, y1, z1)), // Top (flat in Z)
        };

        var prims = new PrimRow[faces.Length];
        var starts = new int[faces.Length + 1];
        var tris = new Tri[faces.Length * 2];
        for (var i = 0; i < faces.Length; i++) {
            var f = faces[i];
            starts[i] = i * 2;
            tris[i * 2] = new Tri { A = f.A, B = f.B, C = f.C, Prim = i };
            tris[(i * 2) + 1] = new Tri { A = f.A, B = f.C, C = f.D, Prim = i };
            prims[i] = new PrimRow(0, elementId, $"uid-{elementId}", category, PrimKind.Solid, f.Box, 2);
        }
        starts[faces.Length] = tris.Length;
        return new Verbs.ManagedSource(
            0, SourceKind.Host, "doc-host", new Placement("doc-host", null), null, null,
            prims, tris, starts, Bvh.Build(tris));
    }

    /// <summary>
    ///     Builds a closed oriented 2-manifold cube [lo, hi]^3 where every face pierced by one of the 5 legacy
    ///     ray directions from (cx, cy, cz) is fanned around an interior vertex placed directly ON that ray!
    /// </summary>
    private static ElementMesh MakeCubeWithVerticesOnOldRayDirections(
        long id, string category, float lo, float hi, double cx, double cy, double cz
    ) {
        var oldDirs = new (double X, double Y, double Z)[] {
            (0.9731, 0.1729, 0.1523),   // exits +X
            (-0.2143, 0.9417, 0.2591),  // exits +Y
            (0.1387, -0.2719, 0.9522),  // exits +Z
            (-0.7813, -0.5129, 0.3557), // exits -X
            (0.4127, 0.6319, -0.6561),  // exits -Z
        };

        var facePins = new Dictionary<int, Vector3>();
        foreach (var d in oldDirs) {
            var tx = d.X > 0 ? (hi - cx) / d.X : d.X < 0 ? (lo - cx) / d.X : double.PositiveInfinity;
            var ty = d.Y > 0 ? (hi - cy) / d.Y : d.Y < 0 ? (lo - cy) / d.Y : double.PositiveInfinity;
            var tz = d.Z > 0 ? (hi - cz) / d.Z : d.Z < 0 ? (lo - cz) / d.Z : double.PositiveInfinity;
            var t = Math.Min(tx, Math.Min(ty, tz));
            var hit = new Vector3((float)(cx + (d.X * t)), (float)(cy + (d.Y * t)), (float)(cz + (d.Z * t)));
            var faceIdx = tx <= ty && tx <= tz ? (d.X > 0 ? 4 : 3)
                : ty <= tz ? (d.Y > 0 ? 2 : 1)
                : (d.Z > 0 ? 5 : 0);
            facePins[faceIdx] = hit;
        }

        var v000 = new Vector3(lo, lo, lo);
        var v100 = new Vector3(hi, lo, lo);
        var v110 = new Vector3(hi, hi, lo);
        var v010 = new Vector3(lo, hi, lo);
        var v001 = new Vector3(lo, lo, hi);
        var v101 = new Vector3(hi, lo, hi);
        var v111 = new Vector3(hi, hi, hi);
        var v011 = new Vector3(lo, hi, hi);

        var quads = new (Vector3 A, Vector3 B, Vector3 C, Vector3 D)[] {
            (v000, v010, v110, v100), // 0: -Z
            (v000, v100, v101, v001), // 1: -Y
            (v010, v011, v111, v110), // 2: +Y
            (v000, v001, v011, v010), // 3: -X
            (v100, v110, v111, v101), // 4: +X
            (v001, v101, v111, v011), // 5: +Z
        };

        var tris = new List<Tri>(24);
        for (var fi = 0; fi < quads.Length; fi++) {
            var (a, b, c, d) = quads[fi];
            if (facePins.TryGetValue(fi, out var p)) {
                tris.Add(new Tri { A = a, B = b, C = p });
                tris.Add(new Tri { A = b, B = c, C = p });
                tris.Add(new Tri { A = c, B = d, C = p });
                tris.Add(new Tri { A = d, B = a, C = p });
            } else {
                tris.Add(new Tri { A = a, B = b, C = c });
                tris.Add(new Tri { A = a, B = c, C = d });
            }
        }
        return new ElementMesh(id, category, new Aabb(lo, lo, lo, hi, hi, hi), tris);
    }

    private sealed record ElementMesh(long Id, string Category, Aabb Box, List<Tri> Tris);

    private static Verbs.ManagedSource BuildSource(IReadOnlyList<ElementMesh> elements) {
        var prims = new PrimRow[elements.Count];
        var starts = new int[elements.Count + 1];
        var allTris = new List<Tri>();
        for (var i = 0; i < elements.Count; i++) {
            var e = elements[i];
            starts[i] = allTris.Count;
            foreach (var t in e.Tris) {
                var copy = t;
                copy.Prim = i;
                allTris.Add(copy);
            }
            prims[i] = new PrimRow(0, e.Id, $"uid-{e.Id}", e.Category, PrimKind.Solid, e.Box, e.Tris.Count);
        }
        starts[elements.Count] = allTris.Count;
        var trisArray = allTris.ToArray();
        return new Verbs.ManagedSource(
            0, SourceKind.Host, "doc-host", new Placement("doc-host", null), null, null,
            prims, trisArray, starts, Bvh.Build(trisArray));
    }

    private static SpatialEvidence CompleteEvidence() {
        var host = new Placement("doc-host", null);
        return new SpatialEvidence(
            "doc-host", 1, new DateTime(2026, 12, 14, 0, 0, 0, DateTimeKind.Utc), SpatialEvidence.HostInternalFt,
            new Resolved([SourceKind.Host], ["Generic Models"], [PrimKind.Solid, PrimKind.Mesh], [], []),
            [new SourceObservation(host, "doc-host", new SourceRevision(RevisionKind.Observed, 1, "v1", null), IdentityMatrix, SceneSourceState.Loaded)],
            [], []);
    }

    private static SpatialEvidence IncompleteEvidenceUnloadedLink() {
        var host = new Placement("doc-host", null);
        var link = new Placement("doc-host", "unloaded-link-uid");
        return new SpatialEvidence(
            "doc-host", 1, new DateTime(2026, 12, 14, 0, 0, 0, DateTimeKind.Utc), SpatialEvidence.HostInternalFt,
            new Resolved([SourceKind.Host, SourceKind.RevitLink], ["Generic Models"], [PrimKind.Solid, PrimKind.Mesh], [], []),
            [
                new SourceObservation(host, "doc-host", new SourceRevision(RevisionKind.Observed, 1, "v1", null), IdentityMatrix, SceneSourceState.Loaded),
                new SourceObservation(link, null, new SourceRevision(RevisionKind.Unavailable, null, null, RevisionUnavailableReason.SourceUnread), IdentityMatrix, SceneSourceState.Unloaded),
            ],
            [],
            [new CoverageGap(link, null, CoverageReason.SourceUnread, 1)]);
    }

    private static ElementMesh MakeBoxElement(long id, string category, double x0, double y0, double z0, double x1, double y1, double z1) {
        var tris = BoxTriangles((float)x0, (float)y0, (float)z0, (float)x1, (float)y1, (float)z1, includeTop: true);
        return new ElementMesh(id, category, new Aabb(x0, y0, z0, x1, y1, z1), tris);
    }

    private static ElementMesh MakeOpenBoxElement(long id, string category, double x0, double y0, double z0, double x1, double y1, double z1) {
        var tris = BoxTriangles((float)x0, (float)y0, (float)z0, (float)x1, (float)y1, (float)z1, includeTop: false);
        return new ElementMesh(id, category, new Aabb(x0, y0, z0, x1, y1, z1), tris);
    }

    /// <summary>Closed L-shaped prism in XY: [0,20]x[0,10] union [0,10]x[10,20], extruded z:[0,10]. Cutout is [10,20]x[10,20].</summary>
    private static ElementMesh MakeLShapeClosedElement(long id, string category) {
        // Two watertight closed boxes meeting only at the inner edge? Build one true single-shell watertight L-prism (6 vertical walls + bottom + top)!
        var v = new Vector2[] {
            new(0, 0), new(20, 0), new(20, 10), new(10, 10), new(10, 20), new(0, 20),
        };
        const float Z0 = 0f, Z1 = 10f;
        var tris = new List<Tri>();
        // Side quads
        for (var i = 0; i < v.Length; i++) {
            var a = v[i];
            var b = v[(i + 1) % v.Length];
            var a0 = new Vector3(a.X, a.Y, Z0);
            var b0 = new Vector3(b.X, b.Y, Z0);
            var b1 = new Vector3(b.X, b.Y, Z1);
            var a1 = new Vector3(a.X, a.Y, Z1);
            tris.Add(new Tri { A = a0, B = b0, C = b1 });
            tris.Add(new Tri { A = a0, B = b1, C = a1 });
        }
        // Bottom cap (4 triangles fanning cleanly with shared diagonals matching the reflex corner v[3]=(10,10))
        void Cap(float z, bool flip) {
            Vector3 P(int idx) => new(v[idx].X, v[idx].Y, z);
            void Add(int i0, int i1, int i2) =>
                tris.Add(flip ? new Tri { A = P(i0), B = P(i2), C = P(i1) } : new Tri { A = P(i0), B = P(i1), C = P(i2) });
            Add(3, 0, 1);
            Add(3, 1, 2);
            Add(3, 4, 5);
            Add(3, 5, 0);
        }
        Cap(Z0, flip: true);
        Cap(Z1, flip: false);
        Assert.That(Verbs.IsClosedManifold(tris), Is.True, "Test L-prism must itself be a verified closed manifold.");
        return new ElementMesh(id, category, new Aabb(0, 0, Z0, 20, 20, Z1), tris);
    }

    private static List<Tri> BoxTriangles(float x0, float y0, float z0, float x1, float y1, float z1, bool includeTop) {
        var v000 = new Vector3(x0, y0, z0);
        var v100 = new Vector3(x1, y0, z0);
        var v110 = new Vector3(x1, y1, z0);
        var v010 = new Vector3(x0, y1, z0);
        var v001 = new Vector3(x0, y0, z1);
        var v101 = new Vector3(x1, y0, z1);
        var v111 = new Vector3(x1, y1, z1);
        var v011 = new Vector3(x0, y1, z1);

        var tris = new List<Tri>(12);
        void Quad(Vector3 a, Vector3 b, Vector3 c, Vector3 d) {
            tris.Add(new Tri { A = a, B = b, C = c });
            tris.Add(new Tri { A = a, B = c, C = d });
        }

        // Bottom, -Y, +Y, -X, +X
        Quad(v000, v010, v110, v100);
        Quad(v000, v100, v101, v001);
        Quad(v010, v011, v111, v110);
        Quad(v000, v001, v011, v010);
        Quad(v100, v110, v111, v101);
        if (includeTop) Quad(v001, v101, v111, v011);
        return tris;
    }
}
