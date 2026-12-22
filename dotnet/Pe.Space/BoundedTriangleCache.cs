namespace Pe.Space;

internal sealed class BoundedTriangleCache<TKey, TValue>(long maxTriangles, Func<TValue, int> triangles) where TKey : notnull {
    private readonly Dictionary<TKey, LinkedListNode<Entry>> _entries = new();
    private readonly LinkedList<Entry> _recency = new();

    internal long MaxTriangles { get; } = maxTriangles;
    internal long RetainedTriangles { get; private set; }
    internal int Count => this._entries.Count;
    internal IEnumerable<TKey> Keys => this._entries.Keys;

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

    internal void Store(TKey key, TValue value) {
        this.Remove(key);
        var node = this._recency.AddLast(new Entry(key, value, triangles(value)));
        this._entries[key] = node;
        this.RetainedTriangles += node.Value.Triangles;
    }

    internal bool Put(TKey key, TValue value) {
        this.Store(key, value);
        this.Evict();
        return this._entries.ContainsKey(key);
    }

    internal void Evict() {
        while (this.RetainedTriangles > this.MaxTriangles && this._recency.First is { } oldest) this.Remove(oldest.Value.Key);
    }

    internal bool Contains(TKey key) => this._entries.ContainsKey(key);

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
