using Newtonsoft.Json.Linq;

namespace Pe.App.Analytics;

// TS owns the schema. ReceiptEnvelopeTests validates these names against its registry.
internal static class ReceiptEventIds {
    internal const string AppBoot = "app_boot";
    internal const string DocumentOpen = "revit_document_open";
    internal const string Closing = "revit_closing";
    internal const string VersionMismatch = "version_mismatch";
    internal const string RibbonClick = "ribbon_click";
    internal const string TelemetryDropped = "telemetry_dropped";

    internal static JObject Usage(string eventId, JObject counters) => new() {
        ["kind"] = "usage", ["event"] = eventId, ["counters"] = counters,
    };

    internal static JObject Producer(JObject body, JObject emitter, string? requestId = null) => new() {
        ["schema"] = 1, ["id"] = Guid.NewGuid().ToString(), ["at"] = DateTime.UtcNow.ToString("o"),
        ["join"] = new JObject { ["requestId"] = Guid.TryParse(requestId, out var id) ? id.ToString() : Guid.NewGuid().ToString() },
        ["body"] = body, ["emitter"] = emitter,
    };
}

/// <summary>No durable delivery queue. An unavailable host costs at most 64 pending facts.</summary>
internal sealed class NativeReceiptBuffer {
    private readonly Queue<JObject> _pending = new();
    private readonly object _gate = new();
    private long _dropped;
    private JObject? _dropFact;

    internal void Enqueue(JObject fact) {
        lock (this._gate) {
            if (this._pending.Count == 64) {
                this._pending.Dequeue();
                this._dropped++;
            }
            this._pending.Enqueue(fact);
        }
    }

    internal JObject? Peek() {
        lock (this._gate) {
            if (this._pending.Count == 0) return null;
            if (this._dropped == 0) return this._pending.Peek();
            var next = this._pending.Peek();
            return this._dropFact ??= ReceiptEventIds.Producer(ReceiptEventIds.Usage(ReceiptEventIds.TelemetryDropped,
                new JObject { ["producer"] = "revit", ["count"] = this._dropped }), (JObject)next["emitter"]!.DeepClone());
        }
    }

    internal void Remove(JObject fact) {
        lock (this._gate) {
            if (ReferenceEquals(fact, this._dropFact)) {
                this._dropped = Math.Max(0, this._dropped - (long)fact["body"]!["counters"]!["count"]!);
                this._dropFact = null;
            }
            else if (this._pending.Count > 0 && ReferenceEquals(this._pending.Peek(), fact))
                this._pending.Dequeue();
        }
    }
}
