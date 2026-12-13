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

    // ---------- pure geometry test helpers ----------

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
