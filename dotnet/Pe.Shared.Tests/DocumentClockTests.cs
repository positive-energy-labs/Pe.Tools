using System.Runtime.CompilerServices;
using NUnit.Framework;
using Pe.Revit;
using Pe.Revit.Global.Services.Host;

namespace Pe.Shared.Tests;

[TestFixture]
public sealed class DocumentClockTests {
    [SetUp]
    public void SetUp() => DocumentClock.ResetForTests();

    [Test]
    public void TracksGranularChangesAndClearsUnsavedOnSave() {
        const string key = "project:local:test-clock-1";
        Assert.That(DocumentClock.Seq(key), Is.EqualTo(0));
        Assert.That(DocumentClock.LastSaveSeq(key), Is.EqualTo(0));

        var s1 = DocumentClock.RecordChange(key, [101L, 102L], ["Create ducts"]);
        var s2 = DocumentClock.RecordChange(key, [102L, 205L], ["Move duct"]);
        Assert.That(s1, Is.EqualTo(1));
        Assert.That(s2, Is.EqualTo(2));
        Assert.That(DocumentClock.LastSaveSeq(key), Is.EqualTo(0));
        Assert.That(DocumentClock.IsUnsavedDirty(key, 101L), Is.True);
        Assert.That(DocumentClock.IsUnsavedDirty(key, 999L), Is.False);

        var since0 = DocumentClock.ChangedSince(key, 0);
        Assert.That(since0.FullInvalidation, Is.False);
        Assert.That(since0.ChangedIds, Is.EquivalentTo(new[] { 101L, 102L, 205L }));

        var since1 = DocumentClock.ChangedSince(key, 1);
        Assert.That(since1.FullInvalidation, Is.False);
        Assert.That(since1.ChangedIds, Is.EquivalentTo(new[] { 102L, 205L }));

        var since2 = DocumentClock.ChangedSince(key, 2);
        Assert.That(since2.FullInvalidation, Is.False);
        Assert.That(since2.ChangedIds, Is.Empty);

        DocumentClock.RecordSave(key);
        Assert.That(DocumentClock.LastSaveSeq(key), Is.EqualTo(s2));
        Assert.That(DocumentClock.IsUnsavedDirty(key, 101L), Is.False);

        var s3 = DocumentClock.RecordChange(key, [300L]);
        Assert.That(s3, Is.EqualTo(3));
        Assert.That(DocumentClock.LastSaveSeq(key), Is.EqualTo(s2));
    }

    [Test]
    public void EmptyRollbackMarksFullInvalidationAndUnsavedUncertainty() {
        const string key = "project:local:test-clock-rollback";
        var s1 = DocumentClock.RecordChange(key, [10L]);
        var s2 = DocumentClock.RecordChange(key, Array.Empty<long>());

        Assert.That(s2, Is.EqualTo(2));
        Assert.That(DocumentClock.ChangedSince(key, s1).FullInvalidation, Is.True);
        Assert.That(DocumentClock.IsUnsavedDirty(key, 999L), Is.True);

        // Saving resolves the unsaved uncertainty while keeping historical queries conservative.
        DocumentClock.RecordSave(key);
        Assert.That(DocumentClock.LastSaveSeq(key), Is.EqualTo(s2));
        Assert.That(DocumentClock.IsUnsavedDirty(key, 999L), Is.False);
        Assert.That(DocumentClock.ChangedSince(key, s1).FullInvalidation, Is.True);
        Assert.That(DocumentClock.ChangedSince(key, s2).FullInvalidation, Is.False);
    }

    [Test]
    public void RenamePreservesStateAndCloseResets() {
        const string oldKey = "project:unsaved:a";
        const string newKey = "project:local:saved-a";
        var s1 = DocumentClock.RecordChange(oldKey, [42L]);
        DocumentClock.RecordSave(oldKey);
        var s2 = DocumentClock.RecordChange(oldKey, [43L]);

        DocumentClock.RecordRename(oldKey, newKey);
        Assert.That(DocumentClock.Seq(oldKey), Is.EqualTo(0));
        Assert.That(DocumentClock.LastSaveSeq(oldKey), Is.EqualTo(0));
        Assert.That(DocumentClock.Seq(newKey), Is.EqualTo(s2));
        Assert.That(DocumentClock.LastSaveSeq(newKey), Is.EqualTo(s1));
        Assert.That(DocumentClock.IsUnsavedDirty(newKey, 43L), Is.True);

        DocumentClock.RecordClose(newKey);
        Assert.That(DocumentClock.Seq(newKey), Is.EqualTo(0));
        Assert.That(DocumentClock.LastSaveSeq(newKey), Is.EqualTo(0));
        Assert.That(DocumentClock.ChangedSince(newKey, s2).FullInvalidation, Is.True);
    }

    [Test]
    public void HistoryEvictionFallsBackToFullInvalidation() {
        const string key = "project:local:test-clock-overflow";
        for (var i = 1; i <= DocumentClock.MaxHistoryEntries + 5; i++)
            DocumentClock.RecordChange(key, [i]);

        Assert.That(DocumentClock.ChangedSince(key, 1).FullInvalidation, Is.True);
        var recent = DocumentClock.ChangedSince(key, DocumentClock.MaxHistoryEntries + 3);
        Assert.That(recent.FullInvalidation, Is.False);
        Assert.That(recent.ChangedIds, Is.EquivalentTo(new[] { (long)DocumentClock.MaxHistoryEntries + 4, (long)DocumentClock.MaxHistoryEntries + 5 }));
    }

    [Test]
    public void FanOutPublishesGranularEmptyRollbackOverflowSaveRenameAndCloseEvents() {
        const string key = "project:local:test-clock-fanout";
        const string renamedKey = "project:local:test-clock-fanout-renamed";

        var changes = new List<DocumentClockChange>();
        var saves = new List<(string Key, long SaveSeq)>();
        var renames = new List<(string OldKey, string NewKey)>();
        var closes = new List<string>();

        void OnChanged(DocumentClockChange change) => changes.Add(change);
        void OnSaved(string k, long saveSeq) => saves.Add((k, saveSeq));
        void OnRenamed(string oldK, string newK) => renames.Add((oldK, newK));
        void OnClosed(string k) => closes.Add(k);

        DocumentClock.DocumentChanged += OnChanged;
        DocumentClock.DocumentSaved += OnSaved;
        DocumentClock.DocumentRenamed += OnRenamed;
        DocumentClock.DocumentClosed += OnClosed;
        try {
            var s1 = DocumentClock.RecordChange(key, [11L, 22L], ["Move Air Terminal"]);
            var s2 = DocumentClock.RecordChange(key, Array.Empty<long>(), ["Rollback Group"]);
            var s3 = DocumentClock.RecordOversizedChange(key, ["Bulk Import"], 2500);
            var huge = Enumerable.Range(1, DocumentClock.MaxDeltaIds + 5).Select(i => (long)i).ToArray();
            var s4 = DocumentClock.RecordChange(key, huge, ["Direct Huge"]);

            DocumentClock.RecordSave(key);
            DocumentClock.RecordRename(key, key.ToUpperInvariant()); // same key ignoring case => no-op
            DocumentClock.RecordRename(key, renamedKey);
            DocumentClock.RecordClose(renamedKey);

            // Rename/close on unseen keys still notify downstream caches (e.g. DocShadow).
            DocumentClock.RecordRename("project:unsaved:unseen", "project:local:unseen");
            DocumentClock.RecordClose("project:local:unseen");

            Assert.That(changes, Has.Count.EqualTo(4));

            Assert.That(changes[0].DocumentKey, Is.EqualTo(key));
            Assert.That(changes[0].Seq, Is.EqualTo(s1));
            Assert.That(changes[0].Uncertain, Is.False);
            Assert.That(changes[0].ChangedIds, Is.EquivalentTo(new[] { 11L, 22L }));
            Assert.That(changes[0].TransactionNames, Is.EquivalentTo(new[] { "Move Air Terminal" }));
            Assert.That(changes[0].TotalReportedIds, Is.EqualTo(2));

            Assert.That(changes[1].Seq, Is.EqualTo(s2));
            Assert.That(changes[1].Uncertain, Is.True);
            Assert.That(changes[1].ChangedIds, Is.Empty);
            Assert.That(changes[1].TransactionNames, Is.EquivalentTo(new[] { "Rollback Group" }));
            Assert.That(changes[1].TotalReportedIds, Is.EqualTo(0));

            Assert.That(changes[2].Seq, Is.EqualTo(s3));
            Assert.That(changes[2].Uncertain, Is.True);
            Assert.That(changes[2].ChangedIds, Is.Empty);
            Assert.That(changes[2].TransactionNames, Is.EquivalentTo(new[] { "Bulk Import" }));
            Assert.That(changes[2].TotalReportedIds, Is.EqualTo(2500));

            Assert.That(changes[3].Seq, Is.EqualTo(s4));
            Assert.That(changes[3].Uncertain, Is.True);
            Assert.That(changes[3].ChangedIds, Is.Empty);
            Assert.That(changes[3].TransactionNames, Is.EquivalentTo(new[] { "Direct Huge" }));
            Assert.That(changes[3].TotalReportedIds, Is.EqualTo(DocumentClock.MaxDeltaIds + 5));

            Assert.That(saves, Is.EqualTo(new[] { (key, s4) }));
            Assert.That(renames, Is.EqualTo(new[] {
                (key, renamedKey),
                ("project:unsaved:unseen", "project:local:unseen")
            }));
            Assert.That(closes, Is.EqualTo(new[] { renamedKey, "project:local:unseen" }));
        } finally {
            DocumentClock.DocumentChanged -= OnChanged;
            DocumentClock.DocumentSaved -= OnSaved;
            DocumentClock.DocumentRenamed -= OnRenamed;
            DocumentClock.DocumentClosed -= OnClosed;
        }
    }

    [Test]
    public void WireGuardIsIdempotentPerTrackerInstance() {
        var table = new ConditionalWeakTable<object, object>();
        var tracker1 = new object();
        var tracker2 = new object();

        Assert.That(DocumentClock.TryClaimOnce(table, tracker1), Is.True);
        Assert.That(DocumentClock.TryClaimOnce(table, tracker1), Is.False, "Re-wiring the same tracker must be a no-op.");
        Assert.That(DocumentClock.TryClaimOnce(table, tracker2), Is.True, "A distinct tracker instance must be wired once.");
        Assert.That(DocumentClock.TryClaimOnce(table, tracker2), Is.False);
    }

    [Test]
    public void SyncDigestChangeCounterTracksOverflowTransactionsAndSurvivesLocalSaves() {
        const string key = "project:local:workshared-1";
        var counter = new SyncDigestStore.ChangeCounter();

        counter.Add(key, [10L, 20L], ["Edit A"]);
        counter.AddOverflow(key, 1500, ["Bulk Edit"]);

        // Local save on DocumentClock does not clear sync-to-sync tracking.
        DocumentClock.RecordChange(key, [10L, 20L], ["Edit A"]);
        DocumentClock.RecordSave(key);

        var peek = counter.PeekSnapshot(key);
        Assert.That(peek.Ids, Is.EquivalentTo(new[] { 10L, 20L }));
        Assert.That(peek.OverflowCount, Is.EqualTo(1500));
        Assert.That(peek.TotalChangedCount, Is.EqualTo(1502));
        Assert.That(peek.TransactionNames, Is.EquivalentTo(new[] { "Edit A", "Bulk Edit" }));

        var taken = counter.TakeSnapshot(key);
        Assert.That(counter.PeekSnapshot(key).TotalChangedCount, Is.EqualTo(0));

        counter.Restore(key, taken);
        Assert.That(counter.PeekSnapshot(key).TotalChangedCount, Is.EqualTo(1502));
        Assert.That(counter.PeekSnapshot(key).TransactionNames, Is.EquivalentTo(new[] { "Edit A", "Bulk Edit" }));

        counter.Rekey(key, "project:local:workshared-2");
        Assert.That(counter.PeekSnapshot(key).TotalChangedCount, Is.EqualTo(0));
        Assert.That(counter.PeekSnapshot("project:local:workshared-2").TotalChangedCount, Is.EqualTo(1502));

        counter.Forget("project:local:workshared-2");
        Assert.That(counter.PeekSnapshot("project:local:workshared-2").TotalChangedCount, Is.EqualTo(0));
    }
}
