using System.Buffers;
using System.IO;
using System.Runtime.InteropServices;

namespace Pe.Revit.Space;

public static partial class Scene {
    private sealed partial class SceneCapture {
        private void WriteGeometry(Partition host, List<ReachPlan> plans, Aabb? crop, SceneVertexWriter writer) {
            var index = new SceneFocusIndex(this._focus.Select(row => row.Row.Box).Concat(this._runs.Select(row => row.Bounds)).Concat(this._frames.Select(row => row.Bounds)).ToArray());
            var runIndex = new SceneFocusIndex(this._runs.Select(row => row.Bounds).ToArray());
            var proximity = context == SceneContextRepresentation.Meshes && this._focus.Count > 0
                ? Bvh.Build(this._focus.SelectMany(row => row.Triangles).ToArray()) : null;

            bool Write(Partition partition, PrimRow row, Tri[] source, bool isFocus, long? category) {
                if (crop is { } region && !row.Box.Overlaps(region)) return false;
                var contains = row.Kind == PrimKind.Solid && index.ContainedBy(row.Box);
                var kept = 0;
                Span<Vector3> polygon = stackalloc Vector3[16];
                var bounds = Aabb.Empty;
                var visited = 0;
                var stopped = false;
                foreach (var t in source) {
                    if ((visited++ & 255) == 0) budget.Check();
                    // Run bounds conservatively retain context around focus that owns no triangles.
                    if (!isFocus && !contains && proximity is not null && !proximity.Within(t, request.ContextPaddingFt)
                        && !(this._runs.Count > 0 && runIndex.Overlaps(Box(t), request.ContextPaddingFt))) continue;
                    if (proximity is null && crop is { } box) {
                        var count = Clip(t, box, polygon);
                        for (var i = 1; i + 1 < count; i++) {
                            var clipped = new Tri { A = polygon[0], B = polygon[i], C = polygon[i + 1], Prim = t.Prim };
                            if (!clipped.IsDegenerate && !Take(clipped)) break;
                        }
                    } else if (!Take(t)) break;
                    if (stopped) break;
                }
                if (kept == 0) return false;
                this._elements.Add(new SceneElement(partition.HandleFor(row), this._triangles * 3, kept * 3, bounds, isFocus, category,
                    SceneRepresentation.Mesh, null));
                this._writtenBounds = this._writtenBounds.Union(bounds);
                this._triangles += kept;
                return true;
                bool Take(Tri triangle) {
                    if (this._triangles + kept >= request.MaxTriangles) {
                        if (isFocus) throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow elementIds or raise the budget.");
                        this._omitted++; this._limit ??= "output-budget"; this.Cut(partition);
                        partition.Outcomes.Add(new Acquisition(partition.Placement, row.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                        stopped = true;
                        return false;
                    }
                    writer.Write(triangle);
                    kept++;
                    bounds = bounds.Union(Box(triangle));
                    return true;
                }
            }

            void Primitive(Partition partition, Element element, Aabb bounds, SceneRun? run, bool isFocus,
                long? categoryId, SceneOrientedBox? knownBox = null, Aabb? sourceBounds = null) {
                if (crop is { } region && !bounds.Overlaps(region)) return;
                if (!isFocus && this._limit == "acquisition-budget") {
                    this._deferred++; this.Cut(partition);
                    partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                    return;
                }
                try {
                    var box = knownBox ?? (run is null ? overview ? OverviewBox(bounds) : this.Timed("family-frames", () => this._oriented.Family(element, partition.Transform)) : null);
                    if (overview && run is null && knownBox is null) this._unavailable.Add(new SceneUnavailableElement(element.Id.Value(), element.UniqueId, element.Category?.Name, "Overview uses bounding box; native geometry is not acquired."));
                    if (run is null && box is null) {
                        if (!isFocus && this._triangles >= request.MaxTriangles) {
                            this._deferred++; this._limit ??= "output-budget"; this.Cut(partition);
                            partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget)); return;
                        }
                        var envelope = !isFocus && context == SceneContextRepresentation.TriangleBoxes && element is DirectShape;
                        // An element's envelope needs its whole geometry, before the scene crop clips any triangles.
                        var captured = this.Timed("meshes", () => this.Capture(partition, element, envelope ? null : crop, bounds, sourceBounds));
                        box = envelope ? this.Timed("meshes", () => TriangleBox.Fit(captured.Triangles, budget.Check)) : null;
                        if (box is null) {
                            var wrote = this.Timed("meshes", () => {
                                var any = false;
                                foreach (var meshRow in captured.Rows) any |= Write(partition, meshRow, captured.Triangles, isFocus, categoryId);
                                return any;
                            });
                            // Only a native read that threw is missing geometry. Nothing to draw, or nothing inside the
                            // crop, is disclosed per source and leaves the picture complete (Cleremont 204, MAP step 3).
                            if (captured.Acquisition.Outcome is AcquisitionOutcome.Failed or AcquisitionOutcome.Partial) {
                                this._omitted++; this._limit ??= "missing-geometry"; this.Cut(partition);
                            } else if (!wrote && !isFocus) this.Classify(partition, captured.Acquisition.Outcome == AcquisitionOutcome.Empty ? "no-geometry" : "outside-crop");
                            return;
                        }
                    }
                    if (run is null) bounds = Oriented.Bounds(box!);
                    else if (!isFocus) bounds = Oriented.Bounds(run);
                    var row = new PrimRow(partition.Source, element.Id.Value(), element.UniqueId, element.Category?.Name ?? "<none>",
                        PrimKind.Element, bounds, 0, HeightRole: HeightRoles.Of(categoryId, element is ImportInstance));
                    this._elements.Add(new SceneElement(partition.HandleFor(row), this._triangles * 3, 0, bounds, isFocus,
                        categoryId, run is null ? SceneRepresentation.OrientedBox : SceneRepresentation.Run, run, box));
                    var approximation = new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported);
                    partition.Outcomes.Add(approximation);
                    partition.RecordScene(new LinkedGeometryStore.Geometry([row], [], approximation));
                    this._writtenBounds = this._writtenBounds.Union(bounds);
                } catch (SceneLimitException ex) {
                    if (isFocus) throw;
                    this._limited++; this._omitted++; this._limit = ex.Reason; this.Cut(partition);
                }
            }

            foreach (var row in this._focus) Write(host, row.Row, row.Triangles, true, row.CategoryId);
            foreach (var row in this._frames) Primitive(host, row.Element, row.Bounds, null, true, row.CategoryId, row.Box);
            foreach (var row in this._runs) Primitive(host, row.Element, row.Bounds, row.Run, true, row.CategoryId);
            if (context != SceneContextRepresentation.None) {
                var candidates = new List<(Partition Source, Partition.Candidate Item, double Distance, int Order)>();
                foreach (var plan in plans) {
                    var partition = plan.Source;
                    budget.Check();
                    var read = this.Timed("reach", () => context == SceneContextRepresentation.Meshes
                        ? partition.ResolveWarm(plan, false, crop, budget)
                        : partition.Load(plan, absorbRunInsulation: context is SceneContextRepresentation.Oriented
                            or SceneContextRepresentation.TriangleBoxes or SceneContextRepresentation.LinkBoxes, excludeDemolished: true));
                    this._reads[partition] = (read, 0, 0);
                    this._broad += read.Counted;
                    foreach (var item in read.Kept) {
                        budget.Check();
                        if (partition.Kind == SourceKind.Host && ids.Contains(item.Id)) continue;
                        var element = item.Live;
                        var linkBox = context == SceneContextRepresentation.LinkBoxes && partition.Kind != SourceKind.Host && element is DirectShape;
                        if ((item.Bounds ?? this.Timed(linkBox ? "link-boxes" : "bounds", () => partition.SceneBounds(element!, linkBox))) is not { } box) {
                            this._omitted++; this._limit ??= "missing-bounds"; this.Cut(partition);
                            partition.Outcomes.Add(new Acquisition(partition.Placement, item.UniqueId, AcquisitionOutcome.Failed, AcquisitionReason.Unsupported));
                            continue;
                        }
                        this._reads[partition] = this._reads[partition] with { Kept = this._reads[partition].Kept + 1 };
                        // ETW showed Revit retains native tessellation allocations; bound what we ask it to tessellate.
                        // Runs and proven family frames avoid tessellation. Unknown frames retain native meshes.
                        if (overview || context is SceneContextRepresentation.Oriented or SceneContextRepresentation.TriangleBoxes or SceneContextRepresentation.LinkBoxes) {
                            Primitive(partition, element!, box.Host, this.Timed("runs", () => ReadRun(element!, partition.Transform)), false,
                                item.CategoryId, box.Link, box.Source);
                            continue;
                        }
                        candidates.Add((partition, item.Bounds is null ? item with { Bounds = box } : item, index.DistanceSquared(box.Host), candidates.Count));
                    }
                }
                // Preserve collector order for equal distances without copying every candidate into a second list.
                candidates.Sort(static (a, b) => {
                    var distance = a.Distance.CompareTo(b.Distance);
                    return distance != 0 ? distance : a.Order.CompareTo(b.Order);
                });
                void DeferRemaining(int start) {
                    this._deferred += candidates.Count - start;
                    for (var j = start; j < candidates.Count; j++) {
                        var rest = candidates[j];
                        this.Cut(rest.Source);
                        rest.Source.Outcomes.Add(new Acquisition(rest.Source.Placement, rest.Item.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                    }
                }
                for (var i = 0; i < candidates.Count; i++) {
                    if (this._triangles >= request.MaxTriangles) {
                        this._limit ??= "output-budget";
                        DeferRemaining(i);
                        break;
                    }
                    var candidate = candidates[i];
                    try {
                        budget.Check();
                        var captured = this.Retain(candidate.Source, candidate.Source.Acquire(candidate.Item, false, crop, budget, this._symbols));
                        var categoryId = candidate.Item.CategoryId;
                        foreach (var row in captured.Rows) Write(candidate.Source, row, captured.Triangles, false, categoryId);
                        if (captured.Acquisition.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed) {
                            this._omitted++; this._limit ??= "missing-geometry"; this.Cut(candidate.Source);
                        }
                    } catch (SceneLimitException ex) {
                        this._limited++; this._limit = ex.Reason; this.Cut(candidate.Source);
                        if (ex.Reason != "element-acquisition-limit") {
                            DeferRemaining(i + 1);
                            break;
                        }
                    }
                }
            }
        }
    }

    private static Aabb Box(Tri t) => new(
        Math.Min(t.A.X, Math.Min(t.B.X, t.C.X)), Math.Min(t.A.Y, Math.Min(t.B.Y, t.C.Y)), Math.Min(t.A.Z, Math.Min(t.B.Z, t.C.Z)),
        Math.Max(t.A.X, Math.Max(t.B.X, t.C.X)), Math.Max(t.A.Y, Math.Max(t.B.Y, t.C.Y)), Math.Max(t.A.Z, Math.Max(t.B.Z, t.C.Z)));

    // Clip once at capture. Every consumer sees the same geometry and picking needs no scope exception.
    internal static int Clip(Tri triangle, Aabb bounds, Span<Vector3> polygon) {
        var box = Box(triangle);
        if (!box.Overlaps(bounds)) return 0;
        polygon[0] = triangle.A;
        polygon[1] = triangle.B;
        polygon[2] = triangle.C;
        if (bounds.Contains(box)) return 3;

        // A convex triangle gains at most one vertex per plane, so nine slots suffice.
        Span<Vector3> scratch = stackalloc Vector3[16];
        var count = 3;
        for (var axis = 0; axis < 3 && count >= 3; axis++) {
            var min = axis == 0 ? bounds.MinX : axis == 1 ? bounds.MinY : bounds.MinZ;
            var max = axis == 0 ? bounds.MaxX : axis == 1 ? bounds.MaxY : bounds.MaxZ;
            count = Half(polygon.Slice(0, count), scratch, axis, min, true);
            if (count < 3) return 0;
            count = Half(scratch.Slice(0, count), polygon, axis, max, false);
        }
        return count >= 3 ? count : 0;
    }

    private static int Half(ReadOnlySpan<Vector3> input, Span<Vector3> output, int axis, double value, bool keepAbove) {
        float Component(Vector3 p) => axis == 0 ? p.X : axis == 1 ? p.Y : p.Z;
        var previous = input[input.Length - 1];
        var previousDistance = Component(previous) - value;
        var count = 0;
        foreach (var current in input) {
            var distance = Component(current) - value;
            // An endpoint on the plane is already emitted once as an inside vertex.
            if (distance > 0 && previousDistance < 0 || distance < 0 && previousDistance > 0)
                output[count++] = Vector3.Lerp(previous, current, (float)(previousDistance / (previousDistance - distance)));
            if (keepAbove ? distance >= 0 : distance <= 0) output[count++] = current;
            previous = current;
            previousDistance = distance;
        }
        return count;
    }
}

/// <summary>Scene vertices are nine little-endian floats per triangle on both Windows targets.</summary>
internal sealed class SceneVertexWriter(Stream output) : IDisposable {
    private const int TriangleBytes = 9 * sizeof(float);
    private readonly byte[] _buffer = ArrayPool<byte>.Shared.Rent(64 * 1024);
    private int _used;

    internal void Write(in Tri triangle) {
        if (this._used + TriangleBytes > this._buffer.Length) this.Drain();
        var values = MemoryMarshal.Cast<byte, float>(this._buffer.AsSpan(this._used, TriangleBytes));
        values[0] = triangle.A.X; values[1] = triangle.A.Y; values[2] = triangle.A.Z;
        values[3] = triangle.B.X; values[4] = triangle.B.Y; values[5] = triangle.B.Z;
        values[6] = triangle.C.X; values[7] = triangle.C.Y; values[8] = triangle.C.Z;
        this._used += TriangleBytes;
    }

    private void Drain() {
        if (this._used == 0) return;
        output.Write(this._buffer, 0, this._used);
        this._used = 0;
    }

    internal void Flush() {
        this.Drain();
        output.Flush();
    }

    public void Dispose() => ArrayPool<byte>.Shared.Return(this._buffer);
}
