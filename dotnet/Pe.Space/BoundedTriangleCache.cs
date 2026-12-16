namespace Pe.Space;

/// <summary>
///     Least-recently-used memory bounded by a triangle budget, the one eviction owner for session acquisition
///     (whole-element geometry and cropped straddler pictures alike). Dictionary plus linked list: touch, put and evict
///     are O(1). Not thread-safe; the owner serializes every call under its own lock.
/// </summary>
internal sealed class BoundedTriangleCache<TKey, TValue>(long maxTriangles, Func<TValue, int> triangles) where TKey : notnull {
    private readonly Dictionary<TKey, LinkedListNode<Entry>> _entries = new();
    // Least recently used first.
    private readonly LinkedList<Entry> _recency = new();

    internal long MaxTriangles { get; } = maxTriangles;
    internal long RetainedTriangles { get; private set; }
    internal int Count => this._entries.Count;
    internal IEnumerable<TKey> Keys => this._entries.Keys;

    /// <summary>A hit becomes the most recently used entry.</summary>
    internal bool TryGet(TKey key, out TValue value) {
        if (this._entries.TryGetValue(key, out var node)) {
            this._recency.Remove(node);
            this._recency.AddLast(node);
            value = node.Value.Value;
            return true;
        }
        value = default!;
        return false;
    }

    /// <summary>Stores <paramref name="value" /> as most recently used without enforcing the cap; pair with <see cref="Evict" />.</summary>
    internal void Store(TKey key, TValue value) {
        this.Remove(key);
        var node = this._recency.AddLast(new Entry(key, value, triangles(value)));
        this._entries[key] = node;
        this.RetainedTriangles += node.Value.Triangles;
    }

    /// <summary>Stores, evicts down to the cap, and reports whether <paramref name="key" /> itself survived. Survival of the
    ///     newest key says nothing about older keys: ask <see cref="ContainsAll" /> for those.</summary>
    internal bool Put(TKey key, TValue value) {
        this.Store(key, value);
        this.Evict();
        return this._entries.ContainsKey(key);
    }

    /// <summary>Evicts least recently used entries until the retained triangles fit the cap.</summary>
    internal void Evict() {
        while (this.RetainedTriangles > this.MaxTriangles && this._recency.First is { } oldest) this.Remove(oldest.Value.Key);
    }

    /// <summary>Membership without touching recency.</summary>
    internal bool Contains(TKey key) => this._entries.ContainsKey(key);

    /// <summary>True only when every key is still retained; recency is left untouched.</summary>
    internal bool ContainsAll(IEnumerable<TKey> keys) => keys.All(this._entries.ContainsKey);

    internal bool Remove(TKey key) {
        if (!this._entries.TryGetValue(key, out var node)) return false;
        this._entries.Remove(key);
        this._recency.Remove(node);
        this.RetainedTriangles -= node.Value.Triangles;
        return true;
    }

    internal void RemoveWhere(Func<TKey, bool> stale) {
        foreach (var key in this._entries.Keys.Where(stale).ToList()) this.Remove(key);
    }

    private sealed record Entry(TKey Key, TValue Value, int Triangles);
}
