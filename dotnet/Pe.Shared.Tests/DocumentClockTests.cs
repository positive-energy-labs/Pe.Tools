using NUnit.Framework;
using Pe.Revit;

namespace Pe.Shared.Tests;

[TestFixture]
public sealed class DocumentClockTests {
    [SetUp]
    public void SetUp() => DocumentClock.ResetForTests();

    [Test]
    public void TracksGranularChangesAndClearsUnsavedOnSave() {
        const string key = "project:local:test-clock-1";
        Assert.That(DocumentClock.Seq(key), Is.EqualTo(0));

        var s1 = DocumentClock.RecordChange(key, [101L, 102L]);
        var s2 = DocumentClock.RecordChange(key, [102L, 205L]);
        Assert.That(s1, Is.EqualTo(1));
        Assert.That(s2, Is.EqualTo(2));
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
        Assert.That(DocumentClock.IsUnsavedDirty(key, 101L), Is.False);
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
        Assert.That(DocumentClock.IsUnsavedDirty(key, 999L), Is.False);
        Assert.That(DocumentClock.ChangedSince(key, s1).FullInvalidation, Is.True);
        Assert.That(DocumentClock.ChangedSince(key, s2).FullInvalidation, Is.False);
    }

    [Test]
    public void RenamePreservesStateAndCloseResets() {
        const string oldKey = "project:unsaved:a";
        const string newKey = "project:local:saved-a";
        var s1 = DocumentClock.RecordChange(oldKey, [42L]);

        DocumentClock.RecordRename(oldKey, newKey);
        Assert.That(DocumentClock.Seq(oldKey), Is.EqualTo(0));
        Assert.That(DocumentClock.Seq(newKey), Is.EqualTo(s1));
        Assert.That(DocumentClock.IsUnsavedDirty(newKey, 42L), Is.True);

        DocumentClock.RecordClose(newKey);
        Assert.That(DocumentClock.Seq(newKey), Is.EqualTo(0));
        Assert.That(DocumentClock.ChangedSince(newKey, s1).FullInvalidation, Is.True);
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
}
