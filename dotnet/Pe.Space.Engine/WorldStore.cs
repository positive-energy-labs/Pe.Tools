using System.Diagnostics;

namespace Pe.Space.Engine;

internal sealed record ElementGeometry(string Key, object ElementId, string Category, Tri[] Triangles,
    Aabb? DeclaredBounds = null, string? UniqueId = null, string? DocumentKey = null, string? LinkInstanceUniqueId = null) {
    internal string IdText => Convert.ToString(this.ElementId, System.Globalization.CultureInfo.InvariantCulture)!;
    internal long IdentityBytes => 256L + 2L * (this.Key.Length + this.Category.Length
        + ((this.ElementId as string)?.Length ?? 0) + (this.UniqueId?.Length ?? 0)
        + (this.DocumentKey?.Length ?? 0) + (this.LinkInstanceUniqueId?.Length ?? 0));
}

internal sealed record WorldGeometry(IReadOnlyList<ElementGeometry> Elements, bool CoverageComplete, Aabb? Scope, int SourceTriangles);

internal sealed class IndexedElement {
    internal IndexedElement(ElementGeometry geometry) {
        this.Geometry = geometry;
        var bounds = geometry.DeclaredBounds ?? Aabb.Empty;
        foreach (ref readonly var triangle in geometry.Triangles.AsSpan()) bounds = bounds.Union(triangle.Bounds);
        if (!bounds.IsValid) throw new InvalidDataException("Invalid element bounds.");
        this.Bounds = bounds;
        this.Bvh = Bvh.Build(geometry.Triangles);
        this.Topology = GeometryContainment.Topology.Build(geometry.Triangles);
    }

    internal ElementGeometry Geometry { get; }
    internal Aabb Bounds { get; }
    internal Bvh Bvh { get; }
    internal GeometryContainment.Topology? Topology { get; }
    internal long ResidentBytes => this.Geometry.IdentityBytes + this.Geometry.Triangles.Length * 36L
        + this.Bvh.ResidentBytes + (this.Topology?.ResidentBytes ?? 0);
}

/// <summary>Top-level tree over placed element bounds. Triangle trees belong to the elements.</summary>
internal sealed class ElementTree {
    private readonly record struct Node(Aabb Bounds, int Element, int Right);
    private readonly IndexedElement[] _elements;
    private readonly Node[] _nodes;

    internal ElementTree(IEnumerable<IndexedElement> elements) {
        this._elements = elements.ToArray();
        this._nodes = this._elements.Length == 0 ? [] : new Node[this._elements.Length * 2 - 1];
        if (this._elements.Length == 0) return;

        var x = Comparer<IndexedElement>.Create((a, b) => Center(a.Bounds, 0).CompareTo(Center(b.Bounds, 0)));
        var y = Comparer<IndexedElement>.Create((a, b) => Center(a.Bounds, 1).CompareTo(Center(b.Bounds, 1)));
        var z = Comparer<IndexedElement>.Create((a, b) => Center(a.Bounds, 2).CompareTo(Center(b.Bounds, 2)));
        var used = 0;
        Build(0, this._elements.Length);

        int Build(int start, int count) {
            var index = used++;
            if (count == 1) {
                this._nodes[index] = new Node(this._elements[start].Bounds, start, 0);
                return index;
            }
            var bounds = Aabb.Empty;
            for (var i = start; i < start + count; i++) bounds = bounds.Union(this._elements[i].Bounds);
            var (dx, dy, dz) = (bounds.MaxX - bounds.MinX, bounds.MaxY - bounds.MinY, bounds.MaxZ - bounds.MinZ);
            Array.Sort(this._elements, start, count, dx >= dy && dx >= dz ? x : dy >= dz ? y : z);
            var half = count / 2;
            Build(start, half);
            var right = Build(start + half, count - half);
            this._nodes[index] = new Node(bounds, -1, right);
            return index;
        }

        static double Center(Aabb b, int axis) => axis switch {
            0 => b.MinX + b.MaxX,
            1 => b.MinY + b.MaxY,
            _ => b.MinZ + b.MaxZ
        };
    }

    internal static long Capacity(int count) => 128L + count * 8L + Math.Max(0, count * 2L - 1) * 56L;

    internal bool Any(Aabb bounds, Func<IndexedElement, bool> match) {
        if (this._nodes.Length == 0) return false;
        Span<int> stack = stackalloc int[64];
        var pending = 1;
        stack[0] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref readonly var node = ref this._nodes[i];
            if (!bounds.Overlaps(node.Bounds)) continue;
            if (node.Element >= 0) {
                if (match(this._elements[node.Element])) return true;
                continue;
            }
            stack[pending++] = node.Right;
            stack[pending++] = i + 1;
        }
        return false;
    }
}

internal sealed class ResidentWorld {
    internal ResidentWorld(long revision, Dictionary<string, IndexedElement> elements, bool complete, Aabb? scope) {
        this.Revision = revision;
        this.Elements = elements;
        this.CoverageComplete = complete;
        this.Scope = scope;
        this.Tree = new ElementTree(elements.Values);
        this.ElementBytes = elements.Values.Sum(e => e.ResidentBytes);
        this.GeometryBytes = Capacity(elements.Count, this.ElementBytes);
    }

    internal long Revision { get; }
    internal Dictionary<string, IndexedElement> Elements { get; }
    internal bool CoverageComplete { get; }
    internal Aabb? Scope { get; }
    internal ElementTree Tree { get; }
    internal long ElementBytes { get; }
    internal long GeometryBytes { get; }
    internal List<CostToGoalField> Fields { get; } = [];
    internal long LastUsed { get; set; }
    internal long ResidentBytes => this.GeometryBytes + this.Fields.Sum(f => f.ReservedBytes);

    internal bool Covers(Aabb bounds) => this.CoverageComplete && (this.Scope is null || this.Scope.Value.Contains(bounds));

    internal static long Capacity(int count, long elementBytes) =>
        512L + ElementTree.Capacity(count) + count * 96L + elementBytes;
}

internal sealed class WorldStore(long maxBytes) {
    private readonly Dictionary<string, ResidentWorld> _worlds = new(StringComparer.Ordinal);
    private readonly object _gate = new();
    private long _sequence;
    private readonly Stopwatch _uptime = Stopwatch.StartNew();

    internal long MaxBytes => maxBytes;
    private long ResidentBytes => this._worlds.Values.Sum(w => w.ResidentBytes);

    // Keep each query or publication in one critical section. A delta acknowledgment and a steer
    // result can then be ordered against exactly one world revision, including under concurrent HTTP.
    internal T Access<T>(Func<T> action) {
        lock (this._gate) return action();
    }

    internal object Health() => new {
        ok = true, pid = Environment.ProcessId, worlds = this._worlds.Count, residentBytes = this.ResidentBytes,
        maxBytes = this.MaxBytes, uptimeMs = this._uptime.ElapsedMilliseconds
    };

    internal ResidentWorld Get(string key) {
        if (!this._worlds.TryGetValue(key, out var world)) throw new EngineException(404, "world-not-found");
        world.LastUsed = ++this._sequence;
        return world;
    }

    internal object Load(string worldKey, long revision, Func<WorldGeometry> read) {
        var watch = Stopwatch.StartNew();
        var geometry = read();
        var readMs = watch.Elapsed.TotalMilliseconds;
        var indexed = new Dictionary<string, IndexedElement>(geometry.Elements.Count, StringComparer.Ordinal);
        long bytes = 0;
        foreach (var element in geometry.Elements) {
            this.CheckCapacity(geometry.Elements.Count, bytes + element.Triangles.Length * 36L);
            var index = new IndexedElement(element);
            if (!indexed.TryAdd(element.Key, index)) throw new InvalidDataException("Repeated placed element.");
            bytes += index.ResidentBytes;
            this.CheckCapacity(geometry.Elements.Count, bytes);
        }
        var world = new ResidentWorld(revision, indexed, geometry.CoverageComplete, geometry.Scope);
        var loadMs = watch.Elapsed.TotalMilliseconds;
        this.Publish(worldKey, world);
        return new {
            worldKey, revision, elements = indexed.Count, triangles = geometry.SourceTriangles,
            indexedTriangles = indexed.Values.Sum(e => e.Geometry.Triangles.Length), loadMs, bvhBuildMs = loadMs - readMs,
            residentBytes = this.ResidentBytes, coverageComplete = world.CoverageComplete
        };
    }

    internal object ApplyDelta(string key, long newRevision, bool uncertain, string[] removed, ElementGeometry[] upserts) {
        var watch = Stopwatch.StartNew();
        var current = this.Get(key);
        if (newRevision <= current.Revision) throw new EngineException(409, "stale-revision");
        var elements = new Dictionary<string, IndexedElement>(current.Elements, StringComparer.Ordinal);
        var changed = new Dictionary<string, ElementGeometry?>(StringComparer.Ordinal);
        Dictionary<string, string?>? keysById = null;
        foreach (var id in removed) changed[Resolve(id)] = null;
        var upsertKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var element in upserts) {
            var elementKey = Resolve(element.Key);
            if (!upsertKeys.Add(elementKey)) throw new ArgumentException("Upsert repeats an element.");
            var previous = current.Elements.GetValueOrDefault(elementKey)?.Geometry;
            changed[elementKey] = element with {
                Key = elementKey,
                Category = element.Category.Length == 0 ? previous?.Category ?? "" : element.Category,
                UniqueId = element.UniqueId ?? previous?.UniqueId,
                DocumentKey = element.DocumentKey ?? previous?.DocumentKey,
                LinkInstanceUniqueId = element.LinkInstanceUniqueId ?? previous?.LinkInstanceUniqueId
            };
        }

        var dirty = new List<Aabb>(changed.Count * 2);
        var bytes = current.ElementBytes;
        foreach (var elementKey in changed.Keys) {
            if (!elements.Remove(elementKey, out var old)) continue;
            dirty.Add(old.Bounds);
            bytes -= old.ResidentBytes;
        }
        foreach (var (elementKey, update) in changed) {
            if (update is null) continue;
            this.CheckCapacity(elements.Count + 1, bytes + update.Triangles.Length * 36L);
            var indexed = new IndexedElement(update);
            bytes += indexed.ResidentBytes;
            this.CheckCapacity(elements.Count + 1, bytes);
            dirty.Add(indexed.Bounds);
            elements.Add(elementKey, indexed);
        }

        var world = new ResidentWorld(newRevision, elements, current.CoverageComplete && !uncertain, current.Scope);
        foreach (var field in current.Fields) {
            if (!uncertain && !dirty.Any(field.DependencyBounds.Overlaps)) world.Fields.Add(field);
        }
        this.Publish(key, world);
        foreach (var field in world.Fields) field.Revision = newRevision;
        return new {
            revision = newRevision, dirtyBoundsCount = dirty.Count,
            invalidatedRoutes = current.Fields.Sum(f => f.TokenCount) - world.Fields.Sum(f => f.TokenCount),
            updateMs = watch.Elapsed.TotalMilliseconds
        };

        string Resolve(string id) {
            if (current.Elements.ContainsKey(id)) return id;
            if (keysById is null) {
                keysById = new Dictionary<string, string?>(current.Elements.Count, StringComparer.Ordinal);
                foreach (var (elementKey, element) in current.Elements) {
                    var numericOrSubjectId = element.Geometry.IdText;
                    if (!keysById.TryAdd(numericOrSubjectId, elementKey)) keysById[numericOrSubjectId] = null;
                }
            }
            if (!keysById.TryGetValue(id, out var found)) return id;
            return found ?? throw new ArgumentException("Ambiguous element ID. Supply its placed element key.");
        }
    }

    internal bool Delete(string key) => this._worlds.Remove(key);

    internal bool RetainField(ResidentWorld world, CostToGoalField field) {
        if (world.GeometryBytes + field.ReservedBytes > this.MaxBytes) return false;
        while (world.Fields.Count >= 32 || this.ResidentBytes + field.ReservedBytes > this.MaxBytes) {
            if (world.Fields.Count > 0) world.Fields.RemoveAt(0);
            else EvictOldest(world);
        }
        world.Fields.Add(field);
        return true;
    }

    private void Publish(string key, ResidentWorld world) {
        if (world.GeometryBytes > this.MaxBytes) throw new EngineException(413, "world-exceeds-budget");
        while (world.ResidentBytes > this.MaxBytes) world.Fields.RemoveAt(0);
        this._worlds.Remove(key);
        while (this.ResidentBytes + world.ResidentBytes > this.MaxBytes) this.EvictOldest();
        world.LastUsed = ++this._sequence;
        this._worlds.Add(key, world);
    }

    private void CheckCapacity(int elements, long elementBytes) {
        if (ResidentWorld.Capacity(elements, elementBytes) > this.MaxBytes)
            throw new EngineException(413, "world-exceeds-budget");
    }

    private void EvictOldest(ResidentWorld? except = null) =>
        this._worlds.Remove(this._worlds.Where(pair => pair.Value != except).MinBy(pair => pair.Value.LastUsed).Key);
}

internal sealed class EngineException(int statusCode, string code) : Exception(code) {
    internal int StatusCode { get; } = statusCode;
}
