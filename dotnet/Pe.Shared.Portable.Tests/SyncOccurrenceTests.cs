using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;
using System.Text;

namespace Pe.Shared.Portable.Tests;

/// <summary>J5: the pure halves of a sync occurrence. The ContentId vector is shared with the host's
/// <c>ts/apps/host/tests/sync-handoff.test.ts</c>, so C# and TypeScript agree to the bit.</summary>
public sealed class SyncOccurrenceTests {
    internal const string SharedVector = "2214013582dcdd987afaf7510d737ef940903fd8083f1a50d82191557d19d2f4";

    private static ElementVersionDigest Vector(string key = "k", int saves = 1, long idOffset = 0) => new(
        key, "t", null, Guid.Empty, saves, false, [
            new ElementVersionRow(9 + idOffset, "b-uid", Guid.Parse("22222222-2222-2222-2222-222222222222"), 5, null),
            new ElementVersionRow(7 + idOffset, "a-uid", Guid.Parse("AAAAAAAA-1111-1111-1111-111111111111"), 4,
                new ElementVersionBox(-0.0078125, 1.23456789, 0, 0.0078125, 1e-7, -12345.6789))
        ], ElementVersionDigests.PhysicalScope, key);

    [Test]
    public void Content_id_matches_the_host_vector_and_ignores_document_identity() {
        Assert.That(ElementVersionDigests.ContentId(Vector()), Is.EqualTo(SharedVector));
        Assert.That(ElementVersionDigests.ContentId(Vector("other-local", 9, 100)), Is.EqualTo(SharedVector),
            "Two locals of one central with equal inventory agree.");
        Assert.That(ElementVersionDigests.ContentId(Vector() with { Scope = ElementVersionDigests.AllElementsScope }),
            Is.Not.EqualTo(SharedVector), "Scopes never share an identity.");
    }

    [Test]
    public void Only_a_retained_capture_advances_the_baseline_and_every_loss_is_a_named_gap() {
        var ledger = new SyncGapLedger();
        Assert.That(ledger.Pending(3), Is.EqualTo(new[] { new SyncGap(null, 3, "opening") }));
        ledger.Retained(3, "c1");
        Assert.That(ledger.Pending(5), Is.Empty);
        ledger.Incomplete(4, 5);
        ledger.Lost(6);
        ledger.Dropped(7);
        Assert.That(ledger.Pending(8).Select(g => (g.FromRevision, g.ToRevision, g.Reason)), Is.EqualTo(new (long?, long, string)[] {
            (4, 5, "incomplete-edit"), (3, 6, "capture-lost"), (3, 7, "spool-full")
        }));
        Assert.That(ledger.BaselineContentId, Is.EqualTo("c1"));
        ledger.Retained(8, "c2");
        Assert.That(ledger.Pending(9), Is.Empty);
    }

    [Test]
    public void The_gap_ledger_stays_bounded_without_dropping_a_gap() {
        var ledger = new SyncGapLedger();
        ledger.Retained(0, "c0");
        for (var i = 0; i < 100; i++) ledger.Incomplete(2 * i, 2 * i + 1);
        var gaps = ledger.Pending(500);
        Assert.That(gaps, Has.Count.LessThanOrEqualTo(32));
        Assert.That(gaps.Sum(g => g.Count), Is.EqualTo(100));
        Assert.That((gaps[0].FromRevision, gaps[^1].ToRevision), Is.EqualTo(((long?)0, 199L)));
    }

    private static Guid Spool(string root, SyncWriter writer, bool captured = false) {
        var id = Guid.NewGuid();
        var basis = new DocumentBasisRef("k", "k", new DocumentOpenFence("inc", "open", 0), 4);
        File.WriteAllBytes(Path.Combine(root, SyncOccurrences.OccurrenceFile(id)), SyncOccurrences.Json(
            new SyncOccurrence(id, DateTimeOffset.UtcNow.AddHours(-3), basis with { Revision = 3 }, basis, "succeeded", "kait", [], writer)));
        if (captured)
            File.WriteAllBytes(Path.Combine(root, SyncOccurrences.CaptureFile(id)),
                SyncOccurrences.Json(new SyncCapture(id, SyncOccurrences.Skipped, "named")));
        return id;
    }

    [Test]
    public void A_capture_is_settled_as_failed_only_once_its_writer_process_is_provably_gone() {
        var root = Directory.CreateTempSubdirectory("pe-sync-spool-").FullName;
        try {
            var self = SyncWriter.Current;
            Assert.That(self.IsGone(), Is.False, "This process is alive and its start time reads back exactly.");
            // A slow capture of a live writer waits, however old the occurrence.
            var slow = Spool(root, self);
            // The same pid now held by a process that started at another instant: the writer is gone.
            var reused = Spool(root, self with { StartedAt = self.StartedAt.AddMinutes(-5) });
            var vanished = Spool(root, new SyncWriter(int.MaxValue - 7, self.StartedAt));
            var landed = Spool(root, self with { StartedAt = self.StartedAt.AddMinutes(-5) }, captured: true);

            Assert.That(SyncOccurrences.SettleAbandoned(root), Is.EquivalentTo(new[] { reused, vanished }));
            Assert.That(File.Exists(Path.Combine(root, SyncOccurrences.CaptureFile(slow))), Is.False);
            var outcome = JObject.Parse(File.ReadAllText(Path.Combine(root, SyncOccurrences.CaptureFile(reused)), Encoding.UTF8));
            Assert.That((string?)outcome["outcome"], Is.EqualTo(SyncOccurrences.Failed));
            Assert.That((string?)outcome["reason"], Does.Contain($"Revit process {self.Pid}").And.Contain("exited before writing this sync's capture"));
            Assert.That((string?)JObject.Parse(File.ReadAllText(Path.Combine(root, SyncOccurrences.CaptureFile(landed))))["outcome"],
                Is.EqualTo(SyncOccurrences.Skipped), "A landed outcome is never overwritten.");
            Assert.That(SyncOccurrences.SettleAbandoned(root), Is.Empty, "Settling is create-only and runs once.");

            // The host's spool schema reads the writer as { pid, startedAt }.
            var occurrence = JObject.Parse(File.ReadAllText(Path.Combine(root, SyncOccurrences.OccurrenceFile(slow))));
            Assert.That(((JObject)occurrence["writer"]!).Properties().Select(p => p.Name), Is.EqualTo(new[] { "pid", "startedAt" }));
        } finally {
            Directory.Delete(root, true);
        }
    }
}
