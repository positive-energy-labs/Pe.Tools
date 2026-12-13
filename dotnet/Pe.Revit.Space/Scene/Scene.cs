using Pe.Revit.Loader.Documents;
using System.IO;

namespace Pe.Revit.Space;

/// <summary>Bounded native meshes and explicit scene primitives in host internal feet.</summary>
public static partial class Scene {
    public static SceneMetadata Write(Document document, SceneRequest request, Stream vertices, System.Threading.CancellationToken cancellationToken = default) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (request.MaxTriangles is < 1 or > 3000000)
            throw new ArgumentException("maxTriangles must be between 1 and 3000000.");
        if (!Enum.IsDefined(typeof(SceneContextRepresentation), request.ContextRepresentation))
            throw new ArgumentException("contextRepresentation must be none, oriented, triangle-boxes, link-boxes or meshes.");
        if (!Finite(request.ContextPaddingFt) || request.ContextPaddingFt is < 0 or > 1000)
            throw new ArgumentException("contextPaddingFt must be between 0 and 1000.");
        // A region is admission, not capture bounds (spatial ledger, 2026-11-02): focus elements keep their own context reach
        // and FocusOnly follows the caller. With no focus the region is the question, so its box is the bounds and the
        // geometry cost is reported like any other read.
        var declared = request.Region?.Resolve(document);
        if (declared is { } admitted) {
            if (request.Bounds is { } given && !admitted.Contains(given))
                throw new ArgumentException("bounds must lie inside the region.");
            if (request.ElementIds is not { Count: > 0 }) request = request with { Bounds = request.Bounds ?? admitted };
        }
        if (request.Bounds is { } b && (!Finite(b.MinX, b.MinY, b.MinZ, b.MaxX, b.MaxY, b.MaxZ)
            || b.MinX >= b.MaxX || b.MinY >= b.MaxY || b.MinZ >= b.MaxZ))
            throw new ArgumentException("bounds must be finite ordered host-internal-ft bounds.");
        var ids = new HashSet<long>(request.ElementIds ?? []);
        if (request.FocusOnly && (ids.Count == 0 || request.Bounds is not null))
            throw new ArgumentException("focusOnly requires elementIds and cannot specify bounds.");
        var overview = request.ContextRepresentation == SceneContextRepresentation.Overview;
        var requestedPadding = request.ContextPaddingFt;
        if (!overview) request = request with { ContextPaddingFt = Math.Max(5, request.ContextPaddingFt) };
        var context = request.FocusOnly ? SceneContextRepresentation.None : request.ContextRepresentation;
        if (context == SceneContextRepresentation.Meshes && ids.Count == 0 && request.Bounds is null)
            throw new ArgumentException("meshes context requires elementIds or explicit bounds.");
        var budget = new SceneBudget(request.MaxTriangles, cancellationToken);
        return new SceneCapture(request, ids, context, overview, budget)
            .Run(document, declared, vertices, requestedPadding, clock, cancellationToken);
    }

    // One capture owns the geometry, counters and coverage for a single Write call.
    private sealed partial class SceneCapture(
        SceneRequest request, HashSet<long> ids, SceneContextRepresentation context, bool overview, SceneBudget budget
    ) {
        // Where native time goes, per phase (MAP step 3 cost split): levels, focus, reach, bounds, runs, family-frames,
        // link-boxes, meshes. Stopwatch reads only; no behaviour depends on them.
        private readonly Dictionary<string, double> _phases = new();
        private readonly List<(Element Element, Aabb Bounds, SceneOrientedBox Box, long? CategoryId)> _frames = new();
        private readonly Oriented _oriented = new(budget);
        private readonly Ingest.SymbolMeshes _symbols = new();
        private readonly List<(PrimRow Row, Tri[] Triangles, long? CategoryId)> _focus = new();
        private readonly List<(Element Element, Aabb Bounds, SceneRun Run, long? CategoryId)> _runs = new();
        private int _focusCount;
        private readonly List<SceneUnavailableElement> _unavailable = new();
        private int _extracted;
        private int _extractedTriangles;
        private int _broad;
        private int _deferred;
        private int _limited;
        private int _omitted;
        private string? _limit;
        private readonly Dictionary<Partition, (SceneReach Reach, int Kept, int Cut)> _reads = new();
        // Post-read classes: elements read whole that are honestly absent from the picture, never a completeness failure.
        private readonly Dictionary<Partition, Dictionary<string, int>> _classified = new();
        private readonly List<SceneElement> _elements = new();
        private int _triangles;
        private Aabb _writtenBounds = Aabb.Empty;

        internal SceneMetadata Run(Document document, Aabb? declared, Stream vertices, double requestedPadding,
            System.Diagnostics.Stopwatch clock, System.Threading.CancellationToken cancellationToken) {
            var levels = this.Timed("levels", () => Levels.Read(document, cancellationToken));
            var world = SpaceWorld.SceneSources(document);
            var host = world.Partitions[0];
            var (planned, reach, detached, plans) = this.PlanFocus(document, declared, world, host);
            world.Acquisition = new GeometryLedger.Read(plans, overview);
            using var writer = new SceneVertexWriter(vertices);
            try {
                var crop = this.ReadFocus(host, planned, reach);
                this._phases["focus"] = clock.Elapsed.TotalMilliseconds - this._phases.GetValueOrDefault("levels");
                var focusGeometryCalls = budget.GeometryCalls;
                this.WriteGeometry(host, plans, crop, writer);
                if (this._elements.Count == 0) {
                    if (this._limit is not null) throw new InvalidOperationException($"Scene acquisition stopped ({this._limit}) before a representation could be published.");
                    throw new ArgumentException("No representation fits this scope and triangle budget.");
                }
                writer.Flush();
                world.QuestionScope = crop;
                world.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
                world.Representation = context.ToString();
                world.AcquisitionRequested = !overview;
                var evidence = world.EvidenceFor(world.Partitions, Filter.Default);
                return new SceneMetadata("space-scene-v6", evidence, crop ?? this._writtenBounds,
                    this._triangles, this._elements, ids.OrderBy(id => id).ToList(), this._omitted, evidence.Sources.Select(source => {
                        var p = world.Partitions.SingleOrDefault(p => p.Placement == source.Placement);
                        var unread = world.Unread.FirstOrDefault(u => u.UniqueId == source.Placement.LinkUniqueId);
                        return new SceneSource(source.Placement, source.DocumentKey ?? "", p is not null ? p.LinkInstanceId : unread.LinkInstanceId,
                            source.ToHost, source.Availability, p?.Doc.Title ?? unread.Name,
                            p is not null && this._reads.TryGetValue(p, out var r)
                                ? new SceneSourceRead(r.Reach.Counted, r.Kept, Merge(r.Reach.Excluded, this._classified.GetValueOrDefault(p)),
                                    r.Reach.RejectedAfterLoad, r.Cut, r.Reach.Milliseconds, r.Reach.QueryMilliseconds,
                                    r.Reach.ExcludeMilliseconds, r.Reach.IterateMilliseconds) : null,
                            p is null ? null : PeDocumentIdentity.SourceOf(p.Doc).Value);
                    }).ToList(), context == SceneContextRepresentation.None ? "focus" : "context", this._unavailable,
                    new SceneWork(this._broad, this._extracted, this._extractedTriangles, clock.Elapsed.TotalMilliseconds,
                        budget.PeakRetainedTriangles, budget.NativeCalls, budget.Diagnostics(), budget.NativeTriangles,
                        budget.GeometryCalls - focusGeometryCalls, this._phases),
                    new SceneCompleteness(this._limit is null && !evidence.Coverage.Any(g => g.Reason != CoverageReason.Approximate),
                        this._deferred, this._limited, this._limit), detached, levels) {
                    RequestedContextPaddingFt = requestedPadding,
                    EffectiveContextPaddingFt = request.ContextPaddingFt
                };
            } finally {
                foreach (var partition in world.Partitions) partition.CloseScene();
            }
        }

        private T Timed<T>(string phase, Func<T> work) {
            var start = System.Diagnostics.Stopwatch.GetTimestamp();
            try { return work(); }
            finally {
                this._phases[phase] = this._phases.GetValueOrDefault(phase)
                    + (System.Diagnostics.Stopwatch.GetTimestamp() - start) * (1000.0 / System.Diagnostics.Stopwatch.Frequency);
            }
        }

        private LinkedGeometryStore.Geometry Capture(Partition partition, Element element, Aabb? region, Aabb? bounds, Aabb? sourceBounds = null) =>
            this.Retain(partition, partition.Acquire(element, false, region, bounds, budget, this._symbols, sourceBounds));

        private LinkedGeometryStore.Geometry Retain(Partition partition, LinkedGeometryStore.Geometry captured) {
            this._extracted++;
            this._extractedTriangles += captured.Triangles.Length;
            partition.RecordScene(captured);
            budget.Retained(this._focusCount + captured.Triangles.Length + this._symbols.TriangleCount);
            return captured;
        }

        private void Cut(Partition partition) {
            if (this._reads.TryGetValue(partition, out var r)) this._reads[partition] = r with { Cut = r.Cut + 1 };
        }

        private void Classify(Partition partition, string kind) {
            if (!this._classified.TryGetValue(partition, out var classes)) this._classified[partition] = classes = new Dictionary<string, int>();
            classes[kind] = classes.TryGetValue(kind, out var n) ? n + 1 : 1;
        }

        private static SceneOrientedBox OverviewBox(Aabb b) => new(
            [(b.MinX + b.MaxX) / 2, (b.MinY + b.MaxY) / 2, (b.MinZ + b.MaxZ) / 2],
            [1, 0, 0], [0, 1, 0], [0, 0, 1],
            [(b.MaxX - b.MinX) / 2, (b.MaxY - b.MinY) / 2, (b.MaxZ - b.MinZ) / 2], SceneBoxFrame.Bounds);
    }

    private static IReadOnlyDictionary<string, int> Merge(IReadOnlyDictionary<string, int> excluded, Dictionary<string, int>? classified) {
        if (classified is null) return excluded;
        var merged = excluded.ToDictionary(pair => pair.Key, pair => pair.Value);
        foreach (var (kind, count) in classified) merged[kind] = merged.TryGetValue(kind, out var n) ? n + count : count;
        return merged;
    }

    private static bool Finite(params double[] values) => values.All(v => !double.IsNaN(v) && !double.IsInfinity(v));
}
