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
        DocumentChanges.Wire(hand);
        var calls = 0;
        DocumentChanges.Observe(hand, (_, _) => calls++);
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
        DocumentChanges.Wire(hand);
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
        DocumentChanges.Wire(hand);
        DocumentCacheMaintenance.Wire(hand);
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
        DocumentChanges.Wire(hand);
        DocumentChanges.Observe(hand, (_, _) => throw new InvalidOperationException("Observer failure under test"));
        var observed = new List<long>();
        DocumentChanges.Observe(hand, (_, change) => observed.AddRange(change.Added));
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
        public event Action<TrackedDocument>? Opened;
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
