using Newtonsoft.Json.Linq;
using Pe.Revit.Loader.Documents;
using System.Globalization;
using System.Reflection;

namespace Pe.App.Host;

/// <summary>Capture immutable facts on the API thread. A stopped Host never holds Revit up or
/// creates a second on-disk journal. The SDK's sync occurrence already covers synchronizes.</summary>
internal sealed class RevitActivityObserver : IDisposable {
    private readonly IDocumentTracker _documents;
    private readonly string? _build;
    private readonly CancellationTokenSource _stop = new();
    private readonly Queue<JObject> _pending = new();
    private bool _sending;

    internal RevitActivityObserver(IDocumentTracker documents, string? build) {
        this._documents = documents;
        this._build = build ?? typeof(AppCore).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .FirstOrDefault(a => a.Key == "Pe.Build")?.Value;
        documents.Saved += this.Saved;
        documents.Observed += this.Observed;
        documents.ActiveChanged += this.Active;
        documents.ViewActivated += this.View;
    }

    private void Saved(TrackedDocument document, DocumentSaveKind kind) {
        if (kind is DocumentSaveKind.Saved or DocumentSaveKind.SavedAs)
            this.Record(document, new { kind = "saved", saveAs = kind == DocumentSaveKind.SavedAs });
    }

    private void Observed(TrackedDocument document, DocumentChange change) {
        if (change.Kind == DocumentChangeKind.Closed)
            this.Record(document, new { kind = "closed" });
    }

    private void Active(TrackedDocument? document) {
        if (document != null) this.Record(document, new { kind = "active" });
    }

    private void View(TrackedDocument document, ElementId viewId) {
        if (viewId != null && viewId != ElementId.InvalidElementId)
            this.Record(document, new { kind = "view", viewId = viewId.Value().ToString(CultureInfo.InvariantCulture) });
    }

    private void Record(TrackedDocument document, object observation) {
        if (document.IsLinked) return;
        var basis = document.Basis;
        var fence = basis.Fence;
        var frame = JObject.FromObject(new {
            source = "revit",
            at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            target = new {
                key = basis.Key.Value,
                fence = new { incarnationId = fence.IncarnationId, openId = fence.OpenId, keyEpoch = fence.KeyEpoch }
            },
            @event = observation
        });
        lock (this._pending) {
            if (this._pending.Count == 128) this._pending.Dequeue();
            this._pending.Enqueue(frame);
            if (this._sending) return;
            this._sending = true;
            var token = this._stop.Token;
            _ = Task.Run(() => this.DrainAsync(token));
        }
    }

    private async Task DrainAsync(CancellationToken stop) {
        while (!stop.IsCancellationRequested) {
            JObject next;
            lock (this._pending) {
                if (this._pending.Count == 0) {
                    this._sending = false;
                    return;
                }
                next = this._pending.Dequeue();
            }
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            // Best effort, never replay a POST with an uncertain outcome.
            await RevitReceiptClient.ObserveAsync(next, this._build, timeout.Token).ConfigureAwait(false);
        }
    }

    public void Dispose() {
        this._documents.Saved -= this.Saved;
        this._documents.Observed -= this.Observed;
        this._documents.ActiveChanged -= this.Active;
        this._documents.ViewActivated -= this.View;
        this._stop.Cancel();
        lock (this._pending) this._pending.Clear();
        this._stop.Dispose();
    }
}
