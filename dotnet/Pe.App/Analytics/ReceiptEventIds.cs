using System.Text.Json.Nodes;

namespace Pe.App.Analytics;

internal static class ReceiptEventIds {
    internal const string AppBoot = "app_boot";
    internal const string DocumentOpen = "revit_document_open";
    internal const string Closing = "revit_closing";
    internal const string VersionMismatch = "version_mismatch";
    internal const string RibbonClick = "ribbon_click";
    internal const string TelemetryDropped = "telemetry_dropped";

    internal static JsonObject Usage(string eventId, JsonObject counters) => new() {
        ["kind"] = "usage",
        ["event"] = eventId,
        ["counters"] = counters,
    };

    internal static JsonObject Producer(JsonObject body, JsonObject emitter, string? requestId = null) => new() {
        ["schema"] = 1,
        ["id"] = Guid.NewGuid().ToString(),
        ["at"] = DateTime.UtcNow.ToString("o"),
        ["join"] = new JsonObject {
            ["requestId"] = Guid.TryParse(requestId, out var id) ? id.ToString() : Guid.NewGuid().ToString()
        },
        ["body"] = body,
        ["emitter"] = emitter,
    };
}

internal sealed class NativeReceiptBuffer {
    private readonly Queue<JsonObject> _pending = new();
    private readonly object _gate = new();
    private long _dropped;
    private JsonObject? _dropFact;

    internal void Enqueue(JsonObject fact) {
        lock (this._gate) {
            if (this._pending.Count == 64) {
                this._pending.Dequeue();
                this._dropped++;
            }
            this._pending.Enqueue(fact);
        }
    }

    internal JsonObject? Peek() {
        lock (this._gate) {
            if (this._pending.Count == 0) return null;
            if (this._dropped == 0) return this._pending.Peek();
            var next = this._pending.Peek();
            return this._dropFact ??= ReceiptEventIds.Producer(
                ReceiptEventIds.Usage(
                    ReceiptEventIds.TelemetryDropped,
                    new JsonObject { ["producer"] = "revit", ["count"] = this._dropped }),
                (JsonObject)next["emitter"]!.DeepClone());
        }
    }

    internal void Remove(JsonObject fact) {
        lock (this._gate) {
            if (ReferenceEquals(fact, this._dropFact)) {
                this._dropped = Math.Max(0, this._dropped - fact["body"]!["counters"]!["count"]!.GetValue<long>());
                this._dropFact = null;
            } else if (this._pending.Count > 0 && ReferenceEquals(this._pending.Peek(), fact)) {
                this._pending.Dequeue();
            }
        }
    }
}
