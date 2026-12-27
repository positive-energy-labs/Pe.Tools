using Autodesk.Revit.DB;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using System.Globalization;
using System.Reflection;
using System.Text.Json.Nodes;

namespace Pe.App.Host;

internal sealed class RevitActivityObserver : IDisposable {
    private readonly IUiDocumentTracker _documents;
    private readonly string? _build;
    private readonly CancellationTokenSource _stop = new();
    private readonly Queue<JsonObject> _pending = new();
    private bool _sending;

    internal RevitActivityObserver(IUiDocumentTracker documents, string? build) {
        this._documents = documents;
        this._build = build ?? typeof(PeToolsProduct).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .FirstOrDefault(a => a.Key == "Pe.Build")?.Value;
        documents.Changed += this.OnChanged;
        documents.Closed += this.OnClosed;
        documents.ActiveChanged += this.OnActive;
        documents.ViewActivated += this.OnView;
    }

    private void OnChanged(DocumentChange change) {
        if (change.SaveKind is DocumentSaveKind.Save or DocumentSaveKind.SaveAs) {
            this.Record(
                change.Document.Key.Id,
                change.Document.Fence,
                new JsonObject {
                    ["kind"] = "saved",
                    ["saveAs"] = change.SaveKind == DocumentSaveKind.SaveAs
                });
        }
    }

    private void OnClosed(DocsCloseResult closed) {
        this.Record(
            closed.DocumentKeyId,
            new OpenFence(closed.DocumentKeyId, string.Empty, 0, 0),
            new JsonObject { ["kind"] = "closed" });
    }

    private void OnActive(TrackedDocumentSummary? summary) {
        if (summary != null)
            this.Record(summary.Key.Id, summary.Fence, new JsonObject { ["kind"] = "active" });
    }

    private void OnView(ViewActivatedInfo info) {
        if (info.Document is not { } summary) return;
        var viewIdVal = info.ViewIdValue ?? (info.ViewId is { } vid && vid != ElementId.InvalidElementId ? vid.Value() : (long?)null);
        if (viewIdVal is { } idVal) {
            this.Record(
                summary.Key.Id,
                summary.Fence,
                new JsonObject {
                    ["kind"] = "view",
                    ["viewId"] = idVal.ToString(CultureInfo.InvariantCulture)
                });
        }
    }

    private void Record(string key, OpenFence fence, JsonObject observation) {
        var frame = new JsonObject {
            ["source"] = "revit",
            ["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["target"] = new JsonObject {
                ["key"] = key,
                ["fence"] = new JsonObject {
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
            JsonObject next;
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
        this._documents.Changed -= this.OnChanged;
        this._documents.Closed -= this.OnClosed;
        this._documents.ActiveChanged -= this.OnActive;
        this._documents.ViewActivated -= this.OnView;
        this._stop.Cancel();
        lock (this._pending) this._pending.Clear();
        this._stop.Dispose();
    }
}
