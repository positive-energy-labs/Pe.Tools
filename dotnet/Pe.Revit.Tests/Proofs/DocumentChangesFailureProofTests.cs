using Autodesk.Revit.DB.Events;
using Pe.Revit.Documents;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData.Families;
using Record = Pe.Revit.Global.Services.Host.SyncDigestStore.ChangeRecord;

namespace Pe.Revit.Tests;

/// <summary>Real SDK identities and edits. HandTracker controls delivery order and can lose the event payload.</summary>
public sealed class DocumentChangesFailureProofTests {
    [Test]
    public void ASecondOwnerCannotReplaceTheFirst(UIApplication uiApplication) {
        var hand = new HandTracker();
        using var pause = DocumentChanges.SuspendForTest();
        using var changes = DocumentChanges.Wire(hand);
        var calls = 0;
        using var observer = changes.Observe((_, _) => calls++);
        WithDocument(uiApplication, (doc, tracked) => {
            var opening = DocumentChanges.Of(doc);
            Assert.Throws<InvalidOperationException>(() => DocumentChanges.Wire(new HandTracker()));
            Assert.That(DocumentChanges.Of(doc), Is.SameAs(opening));
            hand.Change(tracked, null!);
            Assert.That(calls, Is.EqualTo(1));
        });
    }

    [Test]
    public void LateCloseKeepsTheLiveOpeningAndItsPendingChanges(UIApplication uiApplication) {
        var hand = new HandTracker();
        using var pause = DocumentChanges.SuspendForTest();
        using var changes = DocumentChanges.Wire(hand);
        WithDocument(uiApplication, (doc, _) => {
            var opening = DocumentChanges.Of(doc)!;
            var sequence = DocumentChanges.Sequence(doc);
            DocShadow.For(doc).Store(Family(5));
            opening.Slot(() => new Record()).Note(new(opening, opening.Key, sequence, [42], [], [], []), null);
            hand.Close(PeDocumentIdentity.KeyOf(doc));
            Assert.Multiple(() => {
                Assert.That(DocumentChanges.Of(doc), Is.SameAs(opening));
                Assert.That(DocumentChanges.Sequence(doc), Is.EqualTo(sequence));
                Assert.That(DocShadow.For(doc).TryGet(5, out var stored), Is.True);
                Assert.That(DocumentChanges.Of(doc)?.Find<Record>()?.Peek().Ids, Is.EqualTo(new long[] { 42 }));
            });
        });
    }

    [Test]
    public void UncopyableChangeInvalidatesBothCachesAndReachesLaterSubscribers(UIApplication uiApplication) {
        var hand = new HandTracker();
        using var pause = DocumentChanges.SuspendForTest();
        using var changes = DocumentChanges.Wire(hand);
        using var cache = DocumentCacheMaintenance.Wire(hand, changes);
        using var sync = changes.Observe(SyncDigestStore.NoteChange);
        var later = false;
        hand.Changed += (_, _) => later = true;
        WithDocument(uiApplication, (doc, tracked) => {
            var record = DocumentChanges.Of(doc)!.Slot(() => new Record());
            var before = DocumentChanges.Sequence(doc);
            DocShadow.For(doc).Store(Family(9));
            Assert.DoesNotThrow(() => hand.Change(tracked, null!));
            var after = DocumentChanges.Sequence(doc);
            Assert.Multiple(() => {
                Assert.That(after, Is.GreaterThan(before));
                Assert.That(DocShadow.For(doc).TryGet(9, out _), Is.False);
                Assert.That(record.Peek().Gaps, Is.EqualTo(new[] { (after, after) }));
                Assert.That(later, Is.True);
            });
        });
    }

    [Test]
    public void ThrowingObserverDoesNotInterruptRealChangeDelivery(UIApplication uiApplication) {
        var hand = new HandTracker();
        using var pause = DocumentChanges.SuspendForTest();
        using var changes = DocumentChanges.Wire(hand);
        using var failing = changes.Observe((_, _) => throw new InvalidOperationException("Observer failure under test"));
        var observed = new List<long>();
        using var laterObserver = changes.Observe((_, change) => observed.AddRange(change.Added));
        var later = false;
        hand.Changed += (_, _) => later = true;
        WithDocument(uiApplication, (doc, tracked) => {
            Exception? escaped = null;
            using var real = new DocumentTracker(uiApplication);
            real.Changed += (sender, e) => {
                if (sender.OpenId != tracked.OpenId) return;
                try { hand.Change(sender, e); } catch (Exception error) { escaped = error; }
            };
            var level = Edit(doc);
            Assert.Multiple(() => {
                Assert.That(escaped, Is.Null);
                Assert.That(observed, Does.Contain(level));
                Assert.That(later, Is.True);
            });
        });
    }

    [Test]
    public void StaleCallbacksAndDisposalsCannotReachTheNextSubscription(UIApplication uiApplication) {
        using var pause = DocumentChanges.SuspendForTest();
        var hand = new HandTracker();
        WithDocument(uiApplication, (doc, tracked) => {
            using var first = DocumentChanges.Wire(hand);
            using var oldCache = DocumentCacheMaintenance.Wire(hand, first);
            using var oldRecord = first.Observe(SyncDigestStore.NoteChange);
            var oldChange = hand.CaptureChanged();
            var oldOpening = DocumentChanges.Of(doc);
            first.Dispose();
            Assert.That(hand.Handlers, Is.EqualTo((0, 0, 0, 0, 0)));
            Assert.That(hand.ChangeFilter, Is.Null);
            Assert.That(DocumentChanges.Of(doc), Is.Null);
            Assert.Throws<ObjectDisposedException>(() => first.Observe(SyncDigestStore.NoteChange));

            using var second = DocumentChanges.Wire(hand);
            using var cache = DocumentCacheMaintenance.Wire(hand, second);
            using var sync = second.Observe(SyncDigestStore.NoteChange);
            var opening = DocumentChanges.Of(doc)!;
            Assert.That(opening, Is.Not.SameAs(oldOpening));
            var record = opening.Slot(() => new Record());
            var before = DocumentChanges.Sequence(doc);
            DocShadow.For(doc).Store(Family(8));
            oldCache.Dispose();
            oldRecord.Dispose();
            first.Dispose();
            oldChange(tracked, null!);
            Assert.That(hand.Handlers, Is.EqualTo((1, 1, 1, 1, 1)));
            Assert.That(DocumentChanges.Sequence(doc), Is.EqualTo(before));
            Assert.That(record.Peek().Gaps, Is.Empty);
            Assert.That(DocShadow.For(doc).TryGet(8, out _), Is.True);
            hand.Change(tracked, null!);
            var after = DocumentChanges.Sequence(doc);
            Assert.That(after, Is.GreaterThan(before));
            Assert.That(DocShadow.For(doc).TryGet(8, out _), Is.False);
            Assert.That(record.Peek().Gaps, Is.EqualTo(new[] { (after, after) }));
            cache.Dispose();
            Assert.That(hand.Handlers, Is.EqualTo((0, 0, 1, 1, 1)));
        });
    }

    [Test]
    public void IdenticalCallbacksKeepTheirOwnPositions(UIApplication uiApplication) {
        using var pause = DocumentChanges.SuspendForTest();
        var hand = new HandTracker();
        using var changes = DocumentChanges.Wire(hand);
        var calls = new List<int>();
        void Same(TrackedDocument tracked, DocumentChanges.Change change) => calls.Add(1);
        using var first = changes.Observe(Same);
        using var marker = changes.Observe((_, _) => calls.Add(2));
        using var last = changes.Observe(Same);
        last.Dispose();
        WithDocument(uiApplication, (_, tracked) => hand.Change(tracked, null!));
        Assert.That(calls, Is.EqualTo(new[] { 1, 2 }));
    }

    [Test]
    public void UnobservedEditsDiscardTheBasisAndResumeTheOriginalShellOnce(UIApplication uiApplication) {
        var shell = DocumentTrackerAccessor.Current!;
        // SDK beta.244 exposes no event census. Compare the actual invocation lists, including their
        // targets, so an extra replay subscription on the payload cannot hide behind idempotent writes.
        Delegate[] Handlers(string field) => ((Delegate)shell.GetType()
            .GetField(field, System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!
            .GetValue(shell)!).GetInvocationList();
        var opened = Handlers("_opened");
        var saved = Handlers("_saved");
        var rekeyed = Handlers("_keyChanged");
        var changed = Handlers("_changed");
        WithDocument(uiApplication, (doc, tracked) => {
            var before = DocumentChanges.Sequence(doc);
            var shadow = DocShadow.For(doc);
            shadow.Store(Family(13));
            using (DocumentChanges.SuspendForTest()) {
                Assert.That(DocumentChanges.Of(doc), Is.Null);
                Assert.That(DocumentChanges.Sequence(doc), Is.Not.EqualTo(DocumentChanges.Sequence(doc)));
                Assert.That(DocShadow.For(doc), Is.Not.SameAs(DocShadow.For(doc)));
                Edit(doc);
                Assert.That(DocumentChanges.Of(doc), Is.Null);
                using var temporary = DocumentChanges.Wire(new HandTracker());
                Assert.That(DocumentChanges.Sequence(doc), Is.GreaterThan(before));
                Assert.That(DocShadow.For(doc).TryGet(13, out _), Is.False);
                DocShadow.For(doc).Store(Family(14));
            }
            var resumed = DocumentChanges.Sequence(doc);
            Assert.That(resumed, Is.GreaterThan(before));
            Assert.That(DocShadow.For(doc), Is.Not.SameAs(shadow));
            Assert.That(DocShadow.For(doc).CachedFamilyCount, Is.Zero);
            Assert.That(Handlers("_opened"), Is.EqualTo(opened));
            Assert.That(Handlers("_saved"), Is.EqualTo(saved));
            Assert.That(Handlers("_keyChanged"), Is.EqualTo(rekeyed));
            Assert.That(Handlers("_changed"), Is.EqualTo(changed));
            var record = DocumentChanges.Of(doc)!.Slot(() => new Record());
            var id = Edit(doc);
            Assert.That(DocumentChanges.Sequence(doc), Is.GreaterThan(resumed));
            Assert.That(record.Peek().Ids, Does.Contain(id));
            DocShadow.For(doc).Store(Family(id));
            using var transaction = new Transaction(doc, "Delete after resuming");
            transaction.Start();
            doc.Delete(id.ToElementId());
            Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            Assert.That(DocShadow.For(doc).TryGet(id, out _), Is.False);
        });
    }

    [Test]
    public void AnAuthorityOpeningDoesNotRequirePayloadMembership(UIApplication uiApplication) {
        using var pause = DocumentChanges.SuspendForTest();
        var hand = new HandTracker();
        using var changes = DocumentChanges.Wire(hand);
        WithDocument(uiApplication, (doc, tracked) => {
            Assert.That(hand.Open, Is.Empty);
            var opening = DocumentChanges.Of(doc);
            Assert.That(opening?.OpenId, Is.EqualTo(tracked.OpenId));
            Assert.That(DocumentChanges.Sequence(doc), Is.EqualTo(DocumentChanges.Sequence(doc)));
        });
    }

    [Test]
    public void EarlyCloseIsSweptOnTheNextMint(UIApplication uiApplication) => CheckSweep(uiApplication, false);

    [Test]
    public void EarlyCloseIsSweptOnTheNextEdit(UIApplication uiApplication) => CheckSweep(uiApplication, true);

    private static void CheckSweep(UIApplication uiApplication, bool onEdit) {
        using var pause = DocumentChanges.SuspendForTest();
        var hand = new HandTracker();
        using var changes = DocumentChanges.Wire(hand);
        string id = "";
        WithDocument(uiApplication, (doc, tracked) => {
            id = tracked.OpenId;
            var opening = DocumentChanges.Of(doc);
            hand.Close(tracked.Key);
            Assert.That(changes.Lookup(id), Is.SameAs(opening));
        });
        Assert.That(PeDocumentIdentity.TryGetKey(id, out _), Is.False);
        Assert.That(changes.Lookup(id), Is.Not.Null, "The payload already saw its only close.");
        WithDocument(uiApplication, (doc, tracked) => {
            if (onEdit) hand.Change(tracked, null!);
            else Assert.That(DocumentChanges.Of(doc), Is.Not.Null);
            Assert.That(changes.Lookup(id), Is.Null);
        });
    }

    [Test]
    public void AFailedShadowObserverClearsItsExistingSlot(UIApplication uiApplication) {
        WithDocument(uiApplication, (doc, tracked) => {
            var shadow = DocShadow.For(doc);
            shadow.Store(Family(41));
            // Force the real eviction code to fail when reading the copied delta.
            var broken = new DocumentChanges.Change(DocumentChanges.Of(doc)!, tracked.Key.Value,
                DocumentChanges.Sequence(doc), null!, [], [], []);
            Assert.Throws<NullReferenceException>(() => DocumentCacheMaintenance.HandleChange(tracked, broken));
            Assert.That(shadow.CachedFamilyCount, Is.Zero);
        });
    }

    [Test]
    public void AnUnreadableWorksharingFlagLeavesAGap(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        TrackedDocument tracked;
        DocumentChanges.Change change;
        try {
            tracked = DocumentTrackerAccessor.Current!.Track(doc);
            change = new(DocumentChanges.Of(doc)!, tracked.Key.Value, DocumentChanges.Sequence(doc), [42], [], [], []);
        } finally { doc.Close(false); }
        Assert.Throws<Autodesk.Revit.Exceptions.InvalidObjectException>(() => _ = tracked.Resolve().IsWorkshared);
        SyncDigestStore.NoteChange(tracked, change);
        Assert.That(change.Opening.Find<Record>()?.Peek().Gaps, Is.EqualTo(new[] { (change.Sequence, change.Sequence) }));
    }

    [Test]
    public void FailedOpenedReplayRollsBackAllCacheHandlers() {
        using var pause = DocumentChanges.SuspendForTest();
        var hand = new HandTracker { FailReplay = true };
        using var changes = DocumentChanges.Wire(hand);
        Assert.Throws<InvalidOperationException>(() => DocumentCacheMaintenance.Wire(hand, changes));
        Assert.That(hand.Handlers, Is.EqualTo((0, 0, 1, 1, 1)));
        Assert.That(hand.ChangeFilter, Is.Null);
    }

    private static long Edit(Document doc) {
        using var transaction = new Transaction(doc, "Edit under observation");
        transaction.Start();
        var level = Level.Create(doc, 42).Id.Value();
        Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
        return level;
    }

    private static void WithDocument(UIApplication ui, Action<Document, TrackedDocument> check) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        try { check(doc, DocumentTrackerAccessor.Current!.Track(doc)); }
        finally { doc.Close(false); }
    }

    private static FamilySnapshotRecord Family(long id) => new(id, $"unique-{id}", $"Family {id}",
        "Mechanical Equipment", VersionGuid: null, TypeNames: [], Parameters: [], Issues: [], IsPartial: false);

    private sealed class HandTracker : IDocumentTracker {
#pragma warning disable CS0067
        private Action<TrackedDocument>? _opened;
        public bool FailReplay { get; init; }
        public event Action<TrackedDocument> Opened {
            add {
                this._opened += value;
                if (this.FailReplay) throw new InvalidOperationException("Opened replay failed");
            }
            remove => this._opened -= value;
        }
        public (int, int, int, int, int) Handlers => (Count(this._opened), Count(this.Saved),
            Count(this.Changed), Count(this.Closed), Count(this.KeyChanged));
        private static int Count(Delegate? handlers) => handlers?.GetInvocationList().Length ?? 0;
        public Action<TrackedDocument, DocumentChangedEventArgs> CaptureChanged() => this.Changed!;
        public event Action<DocumentKey>? Closed;
        public event Action<TrackedDocument, DocumentChangedEventArgs>? Changed;
        public event Action<TrackedDocument, ElementId>? ViewActivated;
        public event Action<TrackedDocument?>? ActiveChanged;
        public event Action<TrackedDocument, DocumentKey>? KeyChanged;
        public event Action<TrackedDocument, DocumentSavingEvent>? Saving;
        public event Action<TrackedDocument, DocumentSaveKind>? Saved;
        public event Action<TrackedDocument, RevitAPIEventStatus>? SynchronizationFinished;
#pragma warning restore CS0067
        public IReadOnlyList<TrackedDocument> Open => [];
        public TrackedDocument? Active => null;
        public Func<DocumentChangedEventArgs, bool>? ChangeFilter { get; set; }
        public TrackedDocument? Find(DocumentKey key) => null;
        public TrackedDocument Track(Document document) => throw new NotSupportedException();
        public void Close(DocumentKey key) => this.Closed?.Invoke(key);
        public void Change(TrackedDocument tracked, DocumentChangedEventArgs e) => this.Changed?.Invoke(tracked, e);
    }
}
