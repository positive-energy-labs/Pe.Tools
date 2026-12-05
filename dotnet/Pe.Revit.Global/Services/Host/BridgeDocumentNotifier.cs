using Autodesk.Revit.UI.Events;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Protocol;
using Serilog;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     Publishes document invalidation events to the TS host while the external bridge is
///     connected. Pure tracker subscriber: identity, dedupe (ActiveChanged), and sandbox
///     filtering (ChangeFilter) are the tracker's job; cache upkeep is DocumentCacheMaintenance's.
///     Opens, activations, re-keys and script completion share one queued census. Change notifications
///     publish their trailing edge: a change
///     inside the 750 ms window arms one pending publish on the next Revit idle past the window,
///     carrying every document that changed in it. Nothing is dropped.
/// </summary>
internal sealed class BridgeDocumentNotifier : IDisposable {
    private static readonly TimeSpan DocumentChangedMinInterval = TimeSpan.FromMilliseconds(750);
    private static readonly TimeSpan RefreshWaitLimit = TimeSpan.FromSeconds(2);
    private readonly IDocumentTracker _documents;
    private readonly RevitTaskQueue _queue;
    private readonly Func<BridgeStateSnapshot> _snapshot;
    private readonly Func<DocumentInvalidationEvent, BridgeStateSnapshot, Task> _publishAsync;
    private readonly object _sync = new();
    /// <summary>Documents changed since the last publish; drained into the next one.</summary>
    private readonly ChangedDocumentKeys _changed = new();
    private bool _disposed;
    private bool _isInitialized;
    private bool _isReplaying;
    /// <summary>Shared only until its API callback starts; a later change needs a later census.</summary>
    private Task? _queuedRefresh;
    private DocumentInvalidationReason _queuedReason;
    private DateTime _lastDocumentChangedNotificationUtc = DateTime.MinValue;
    /// <summary>The single armed trailing publish; null when none is pending.</summary>
    private EventHandler<IdlingEventArgs>? _trailing;

    public BridgeDocumentNotifier(
        IDocumentTracker documents,
        RevitTaskQueue queue,
        Func<BridgeStateSnapshot> snapshot,
        Func<DocumentInvalidationEvent, BridgeStateSnapshot, Task> publishAsync
    ) {
        this._documents = documents;
        this._queue = queue;
        this._snapshot = snapshot;
        this._publishAsync = publishAsync;
    }

    public void Dispose() {
        lock (this._sync) {
            if (this._disposed)
                return;

            if (this._trailing is not null) {
                RevitUiSession.CurrentUIApplication.Idling -= this._trailing;
                this._trailing = null;
            }

            if (this._isInitialized) {
                this._documents.Opened -= this.OnOpened;
                this._documents.Closed -= this.OnClosed;
                this._documents.ActiveChanged -= this.OnActiveChanged;
                this._documents.KeyChanged -= this.OnKeyChanged;
                this._documents.Changed -= this.OnChanged;
            }

            this._disposed = true;
        }
    }

    public void InitializeSubscriptions() {
        lock (this._sync) {
            if (this._disposed || this._isInitialized)
                return;

            // Opened replays every open document synchronously inside the subscribe; the initial
            // state publish covers that, so replay notifications are suppressed.
            this._isReplaying = true;
            this._documents.Opened += this.OnOpened;
            this._isReplaying = false;
            this._documents.Closed += this.OnClosed;
            this._documents.ActiveChanged += this.OnActiveChanged;
            this._documents.KeyChanged += this.OnKeyChanged;
            this._documents.Changed += this.OnChanged;
            this._isInitialized = true;
        }
    }

    public Task PublishInitialStateAsync() =>
        this.PublishCurrentAsync(DocumentInvalidationReason.Changed);

    public async Task RefreshAfterRunAsync(CancellationToken cancellationToken) {
        var refresh = this.QueueRefresh();
        // Bound the caller's wait, not the queue item: a modal must not cancel the eventual census.
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var deadline = Task.Delay(RefreshWaitLimit, wait.Token);
        if (await Task.WhenAny(refresh, deadline).ConfigureAwait(false) != refresh
            && !cancellationToken.IsCancellationRequested)
            Log.Warning("Host bridge document refresh exceeded {WaitMs} ms; responding without waiting for the census.",
                RefreshWaitLimit.TotalMilliseconds);
        wait.Cancel();
    }

    private void OnOpened(TrackedDocument tracked) {
        if (this._isReplaying)
            return;
        // LoadFamily can remove its internal document without DocumentClosed. UI Idling is not
        // a completion boundary in a headless session; queue a fresh census after this API call.
        _ = this.QueueRefresh();
    }

    private Task QueueRefresh(DocumentInvalidationReason reason = DocumentInvalidationReason.Changed) {
        lock (this._sync) {
            if (this._disposed)
                return Task.CompletedTask;
            if (this._queuedRefresh is null || reason == DocumentInvalidationReason.Closed)
                this._queuedReason = reason;
            if (this._queuedRefresh is not null)
                return this._queuedRefresh;

            var completion = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            this._queuedRefresh = completion.Task;
            _ = this.PublishAfterApiCallAsync(completion);
            return completion.Task;
        }
    }

    private async Task PublishAfterApiCallAsync(TaskCompletionSource<bool> completion) {
        try {
            var publish = await this._queue.Run(
                _ => {
                    DocumentInvalidationReason reason;
                    lock (this._sync) {
                        reason = this._queuedReason;
                        this._queuedRefresh = null;
                        if (this._disposed)
                            return Task.CompletedTask;
                    }
                    return this.PublishCurrentAsync(reason);
                },
                // A request id forces queueing even inside a native event outside a queue run.
                new RevitRunOptions { Label = "bridge document census", RequestId = Guid.NewGuid().ToString("N") }
            ).ConfigureAwait(false);
            await publish.ConfigureAwait(false);
        } catch (Exception ex) {
            Log.Warning(ex, "Host bridge failed to refresh documents after API call.");
        } finally {
            lock (this._sync) {
                // Refusal can bypass the callback. Do not clear a newer queued census.
                if (ReferenceEquals(this._queuedRefresh, completion.Task))
                    this._queuedRefresh = null;
            }
            completion.TrySetResult(true);
        }
    }

    private void OnClosed(DocumentKey key) =>
        // The SDK can raise Closed while assembling its identity snapshot. Read after that cut is published.
        _ = this.QueueRefresh(DocumentInvalidationReason.Closed);

    private void OnActiveChanged(TrackedDocument? active) =>
        // The SDK marks its roster stale in a separate ViewActivated handler. Read after both handlers return.
        _ = this.QueueRefresh();

    // The SDK publishes the new key and its lineage when the save call settles.
    // A snapshot inside KeyChanged still reads the previous SDK cut.
    private void OnKeyChanged(TrackedDocument tracked, DocumentKey previous) {
        lock (this._sync) this._changed.Rekeyed(previous, tracked.Key);
        _ = this.QueueRefresh();
    }

    private void OnChanged(TrackedDocument tracked, Autodesk.Revit.DB.Events.DocumentChangedEventArgs e) {
        lock (this._sync) {
            if (this._disposed)
                return;

            this._changed.Changed(tracked.Key);
            var utcNow = DateTime.UtcNow;
            if (utcNow - this._lastDocumentChangedNotificationUtc < DocumentChangedMinInterval) {
                this.ArmTrailingPublish();
                return;
            }

            this._lastDocumentChangedNotificationUtc = utcNow;
        }

        _ = this.PublishCurrentAsync(DocumentInvalidationReason.Changed);
    }

    /// <summary>
    ///     Arms at most one trailing publish. Idling is the only Revit API thread we can hand a
    ///     delayed publish to (the snapshot reads the API); it fires past the window and unarms.
    /// </summary>
    private void ArmTrailingPublish() {
        if (this._trailing is not null)
            return;

        var uiApplication = RevitUiSession.CurrentUIApplication;
        this._trailing = (_, _) => {
            lock (this._sync) {
                if (this._trailing is null)
                    return;
                if (!this._disposed
                    && DateTime.UtcNow - this._lastDocumentChangedNotificationUtc < DocumentChangedMinInterval)
                    return;

                uiApplication.Idling -= this._trailing;
                this._trailing = null;
                if (this._disposed)
                    return;

                this._lastDocumentChangedNotificationUtc = DateTime.UtcNow;
            }

            _ = this.PublishCurrentAsync(DocumentInvalidationReason.Changed);
        };
        uiApplication.Idling += this._trailing;
    }

    private Task PublishCurrentAsync(DocumentInvalidationReason reason) {
        var snapshot = this._snapshot();
        List<string> changed;
        lock (this._sync) changed = this._changed.Drain(snapshot.OpenDocuments);

        var payload = new DocumentInvalidationEvent(
            reason,
            snapshot.ActiveDocumentTitle,
            snapshot.ActiveDocumentKey,
            snapshot.ActiveDocumentPath,
            snapshot.ActiveDocumentIsFamilyDocument,
            snapshot.ActiveDocumentIsWorkshared,
            snapshot.ActiveDocumentIsModelInCloud,
            snapshot.ActiveDocumentCloudProjectGuid,
            snapshot.ActiveDocumentCloudModelGuid,
            snapshot.ActiveDocumentCloudModelUrn,
            snapshot.HasActiveDocument,
            snapshot.OpenDocuments.Count,
            snapshot.ActiveDocumentObservedAtUnixMs,
            changed,
            RevitVersion: snapshot.RevitVersion
        );
        return this.PublishAsync(payload, snapshot);
    }

    private async Task PublishAsync(DocumentInvalidationEvent payload, BridgeStateSnapshot snapshot) {
        try {
            await this._publishAsync(payload, snapshot);
        } catch (Exception ex) {
            Log.Warning(ex, "Host bridge failed to publish document invalidation event.");
        }
    }
}

/// <summary>
///     The documents changed since the last publish, held by SDK key (ADR 0060). A re-key is queued, because the SDK
///     publishes the new key only when the save settles: a cut that still names the old key reads the document there,
///     and the first cut that names the new key follows the re-key. A changed key the cut does not name has left the
///     roster, and its close is the notice.
/// </summary>
internal sealed class ChangedDocumentKeys {
    private readonly HashSet<string> _keys = new(StringComparer.Ordinal);
    private readonly List<(string From, string To)> _rekeys = [];

    public void Changed(DocumentKey key) => this._keys.Add(key.Value);

    public void Rekeyed(DocumentKey from, DocumentKey to) => this._rekeys.Add((from.Value, to.Value));

    /// <summary>The changed keys that <paramref name="roster" /> names. Empties the set.</summary>
    public List<string> Drain(IReadOnlyList<BridgeDocumentSnapshot> roster) {
        bool Names(string key) => roster.Any(row => row.Key == key);
        foreach (var (from, to) in this._rekeys) {
            // Read each re-keyed document under the key this cut names it by.
            var (stale, current) = Names(to) ? (from, to) : (to, from);
            if (this._keys.Remove(stale)) this._keys.Add(current);
        }
        this._rekeys.RemoveAll(rekey => Names(rekey.To) || !Names(rekey.From));
        var changed = this._keys.Where(Names).ToList();
        this._keys.Clear();
        return changed;
    }
}
