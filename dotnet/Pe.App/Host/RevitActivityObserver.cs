using Autodesk.Revit.DB;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using System.Globalization;
using System.Reflection;
using Newtonsoft.Json.Linq;

namespace Pe.App.Host;

internal sealed class RevitActivityObserver : IDisposable {
    private readonly IUiDocumentTracker _documents;
    private readonly string? _build;
    private readonly CancellationTokenSource _stop = new();
    private readonly Queue<JObject> _pending = new();
    private readonly Dictionary<string, OpenFence> _knownFences = new(StringComparer.Ordinal);
    private bool _sending;

    internal RevitActivityObserver(IUiDocumentTracker documents, string? build) {
        this._documents = documents;
        this._build = build ?? typeof(PeToolsProduct).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .FirstOrDefault(a => a.Key == "Pe.Build")?.Value;
        foreach (var doc in documents.ListDocuments()) {
            this.RememberFence(doc.Key.Id, doc.Fence);
        }
        documents.Opened += this.OnOpened;
        documents.Changed += this.OnChanged;
        documents.Saved += this.OnSaved;
        documents.Closed += this.OnClosed;
        documents.ActiveChanged += this.OnActive;
        documents.ViewActivated += this.OnView;
        documents.LineageChanged += this.OnLineage;
    }

    private void RememberFence(string keyId, OpenFence fence) {
        if (string.IsNullOrWhiteSpace(keyId) || string.IsNullOrWhiteSpace(fence.OpenIncarnationId)) return;
        lock (this._knownFences) {
            this._knownFences[keyId] = fence;
        }
    }

    private OpenFence? TakeKnownFence(DocsCloseResult closed) {
        lock (this._knownFences) {
            if (!string.IsNullOrWhiteSpace(closed.DocumentKeyId)
                && this._knownFences.TryGetValue(closed.DocumentKeyId, out var direct)) {
                this._knownFences.Remove(closed.DocumentKeyId);
                return direct;
            }
            if (closed.RemovedOpenIds is { Count: > 0 }) {
                var removedSet = new HashSet<string>(closed.RemovedOpenIds, StringComparer.Ordinal);
                foreach (var kvp in this._knownFences.ToList()) {
                    if (removedSet.Contains(kvp.Value.OpenSequence.ToString(CultureInfo.InvariantCulture))) {
                        this._knownFences.Remove(kvp.Key);
                        return kvp.Value;
                    }
                }
            }
            return null;
        }
    }

    private void OnOpened(TrackedDocumentSummary summary) =>
        this.RememberFence(summary.Key.Id, summary.Fence);

    private void OnSaved(TrackedDocumentSummary summary) =>
        this.RememberFence(summary.Key.Id, summary.Fence);

    private void OnLineage(DocumentLineageEvent lineage) {
        if (lineage.Document is not null) {
            this.RememberFence(lineage.Document.Key.Id, lineage.Document.Fence);
        }
    }

    private void OnChanged(DocumentChange change) {
        this.RememberFence(change.Document.Key.Id, change.Document.Fence);
        if (change.SaveKind is DocumentSaveKind.Save or DocumentSaveKind.SaveAs) {
            this.Record(
                change.Document.Key.Id,
                change.Document.Fence,
                new JObject {
                    ["kind"] = "saved",
                    ["saveAs"] = change.SaveKind == DocumentSaveKind.SaveAs
                });
        }
    }

    private void OnClosed(DocsCloseResult closed) {
        var fence = this.TakeKnownFence(closed);
        if (fence is null || string.IsNullOrWhiteSpace(fence.OpenIncarnationId)) return;
        this.Record(
            closed.DocumentKeyId,
            fence,
            new JObject { ["kind"] = "closed" });
    }

    private void OnActive(TrackedDocumentSummary? summary) {
        if (summary != null) {
            this.RememberFence(summary.Key.Id, summary.Fence);
            this.Record(summary.Key.Id, summary.Fence, new JObject { ["kind"] = "active" });
        }
    }

    private void OnView(ViewActivatedInfo info) {
        if (info.Document is not { } summary) return;
        this.RememberFence(summary.Key.Id, summary.Fence);
        var viewIdVal = info.ViewIdValue ?? (info.ViewId is { } vid && vid != ElementId.InvalidElementId ? vid.Value() : (long?)null);
        if (viewIdVal is { } idVal) {
            this.Record(
                summary.Key.Id,
                summary.Fence,
                new JObject {
                    ["kind"] = "view",
                    ["viewId"] = idVal.ToString(CultureInfo.InvariantCulture)
                });
        }
    }

    private void Record(string key, OpenFence fence, JObject observation) {
        var frame = new JObject {
            ["source"] = "revit",
            ["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["target"] = new JObject {
                ["key"] = key,
                ["fence"] = new JObject {
                    ["incarnationId"] = fence.OpenIncarnationId,
                    ["openId"] = fence.OpenSequence.ToString(CultureInfo.InvariantCulture),
                    ["keyEpoch"] = 0
                }
            },
            ["event"] = observation
        };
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
            await RevitReceiptClient.ObserveAsync(next, this._build, timeout.Token).ConfigureAwait(false);
        }
    }

    public void Dispose() {
        this._documents.Opened -= this.OnOpened;
        this._documents.Changed -= this.OnChanged;
        this._documents.Saved -= this.OnSaved;
        this._documents.Closed -= this.OnClosed;
        this._documents.ActiveChanged -= this.OnActive;
        this._documents.ViewActivated -= this.OnView;
        this._documents.LineageChanged -= this.OnLineage;
        this._stop.Cancel();
        lock (this._pending) this._pending.Clear();
        lock (this._knownFences) this._knownFences.Clear();
        this._stop.Dispose();
    }
}
