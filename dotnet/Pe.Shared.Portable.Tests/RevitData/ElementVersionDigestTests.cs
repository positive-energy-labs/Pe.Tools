using NUnit.Framework;
using Pe.Shared.RevitData;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public sealed class ElementVersionDigestTests {
    private static readonly Guid V1 = new("00000000-0000-0000-0000-000000000001");
    private static readonly Guid V2 = new("00000000-0000-0000-0000-000000000002");

    private static ElementVersionRow Row(long id, Guid version, double? x) =>
        new(id, $"uid-{id}", version, -2000080, x is { } min ? new ElementVersionBox(min, 0, 0, min + 1, 1, 1) : null);

    private static ElementVersionDigest Digest(string key, params ElementVersionRow[] rows) =>
        new(key, "Model", null, Guid.NewGuid(), 7, false, rows);

    [Test]
    public void Diff_sorts_elements_into_created_deleted_changed_and_unchanged_after_a_file_round_trip() {
        var before = Digest("project:file:c:/old.rvt",
            Row(1, V1, 0), Row(2, V1, 0), Row(3, V1, 0), Row(4, V1, 0), Row(5, V1, null), Row(6, V1, null));
        var after = Digest("project:file:c:/new.rvt",
            Row(1, V1, 0), // unchanged
            Row(3, V2, 5), // changed, box moved
            Row(4, V2, 0.005), // changed, box inside the tolerance
            Row(5, V2, null), // changed, never had a box
            Row(6, V2, 0), // changed, box appeared
            Row(9, V1, 0)); // created; 2 is deleted

        using var file = new MemoryStream();
        ElementVersionDigests.Write(file, before);
        file.Position = 0;
        var stored = ElementVersionDigests.Read(file);
        var diff = ElementVersionDigests.Diff(stored, after);

        Assert.Multiple(() => {
            Assert.That(stored.Rows, Is.EqualTo(before.Rows), "the file returns the rows it was given");
            Assert.That((stored.DocumentKey, stored.DocumentVersionGuid, stored.NumberOfSaves),
                Is.EqualTo((before.DocumentKey, before.DocumentVersionGuid, before.NumberOfSaves)));
            Assert.That(diff.Created.Select(row => row.ElementId), Is.EqualTo(new long[] { 9 }));
            Assert.That(diff.Deleted.Select(row => row.ElementId), Is.EqualTo(new long[] { 2 }));
            Assert.That(diff.Changed.Select(change => (change.After.ElementId, change.BoxChanged)),
                Is.EqualTo(new[] { (3L, true), (4L, false), (5L, false), (6L, true) }));
            Assert.That(diff.UnchangedCount, Is.EqualTo(1));
            Assert.That(ElementVersionDigests.Diff(stored, after, 0.001).Changed[1].BoxChanged, Is.True,
                "the tolerance is the caller's");
        });
    }

    [Test]
    public void Read_refuses_a_file_of_another_schema() {
        using var file = new MemoryStream();
        ElementVersionDigests.Write(file, Digest("k") with { SchemaVersion = 99 });
        file.Position = 0;

        _ = Assert.Throws<InvalidDataException>(() => ElementVersionDigests.Read(file));
    }
}
