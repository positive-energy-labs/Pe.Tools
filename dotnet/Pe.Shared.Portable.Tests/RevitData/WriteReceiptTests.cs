using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.RevitData;

namespace Pe.Shared.Portable.Tests.RevitData;

[TestFixture]
public sealed class WriteReceiptTests {
    private static readonly DocumentBasisRef Opened = new("project:file:local", "project:file:central", new("inc-1", "open-1", 0), 7);
    private static readonly ModelStateRef State = new(Opened, Guid.Parse("7d0e6d0a-3c56-4f0e-9d6b-0b1f1f7b2a10"), 12);

    private static DocumentIntervalStep Deleted(long[] ids, string?[] names, DocumentIntervalKind kind = DocumentIntervalKind.Edit) =>
        new(Opened, Opened, kind, [], [], ids, true) { DeletedUniqueIds = names };

    private static DocumentIntervalSnapshot Feed(params DocumentIntervalStep[] steps) => new(true, steps);

    private static WriteElement[] Live(params long[] ids) => ids.Select(id => new WriteElement(id, $"u-{id}")).ToArray();

    [Test]
    public void An_element_added_then_deleted_in_one_request_is_in_neither_list_and_the_rest_are_named() {
        var (added, modified, deleted, gap) = WriteReceipts.Net(
            [new(Live(10, 11), Live(5), []), new([], Live(5, 6), [11, 6])], Feed(Deleted([], []), Deleted([11, 6], [null, null])));
        Assert.Multiple(() => {
            Assert.That(added, Is.EqualTo(new WriteElements([new(10, "u-10")], 1, 0)).Using<WriteElements>(Same));
            Assert.That(modified, Is.EqualTo(new WriteElements([new(5, "u-5")], 1, 0)).Using<WriteElements>(Same));
            Assert.That(deleted, Is.EqualTo(new WriteElements([new(6, "u-6")], 1, 0)).Using<WriteElements>(Same),
                "a deletion takes the name the request saw earlier when the feed has none");
            Assert.That(gap, Is.False);
        });
    }

    [Test]
    public void A_deletion_the_feed_could_not_name_is_counted_unknown_and_never_dropped() {
        var (_, _, deleted, gap) = WriteReceipts.Net([new([], [], [40, 41])], Feed(Deleted([40, 41], [null, "u-41"])));
        Assert.Multiple(() => {
            Assert.That(deleted, Is.EqualTo(new WriteElements([new(40, null), new(41, "u-41")], 2, 1)).Using<WriteElements>(Same));
            Assert.That(gap, Is.False, "an unnamed deletion is unknown, not a missed span");
        });
    }

    [Test]
    public void A_request_longer_than_the_feed_remembers_still_names_what_it_added_and_modified() {
        var commits = Enumerable.Range(1, 200).Select(n => new ObservedIds(Live(1000 + n), Live(7), n == 200 ? [1001, 40] : [])).ToList();
        var (added, modified, deleted, gap) = WriteReceipts.Net(commits, new(false, []));
        Assert.Multiple(() => {
            Assert.That((added.Total, added.Unknown), Is.EqualTo((199, 0)));
            Assert.That(added.Elements.Select(element => element.UniqueId), Has.All.Not.Null);
            Assert.That(modified, Is.EqualTo(new WriteElements([new(7, "u-7")], 1, 0)).Using<WriteElements>(Same));
            Assert.That(deleted, Is.EqualTo(new WriteElements([new(40, null)], 1, 1)).Using<WriteElements>(Same),
                "only the deletion the feed missed is unknown");
            Assert.That(gap, Is.True);
        });
    }

    [Test]
    public void A_missed_span_is_a_gap() {
        var seen = new ObservedIds([], [new(7, null)], []);
        Assert.Multiple(() => {
            Assert.That(WriteReceipts.Net([seen], null).Gap, Is.True, "no readable feed");
            Assert.That(WriteReceipts.Net([seen], new(false, [])).Gap, Is.True, "a broken interval");
            Assert.That(WriteReceipts.Net([seen], Feed(Deleted([], []) with { Complete = false })).Gap, Is.True, "an incomplete step");
            Assert.That(WriteReceipts.Net([seen], Feed(Deleted([], [], DocumentIntervalKind.Synchronized))).Gap, Is.True, "a synchronize can renumber ids");
            Assert.That(WriteReceipts.Net([seen], Feed(Deleted([], [], DocumentIntervalKind.Saved))).Gap, Is.False);
            Assert.That(WriteReceipts.Net([seen], null).Modified, Is.EqualTo(new WriteElements([new(7, null)], 1, 1)).Using<WriteElements>(Same),
                "an element that could not be read when it changed is unknown");
        });
    }

    [Test]
    public void Changes_in_other_documents_are_counted_per_document_and_never_folded_into_the_target() {
        ObservedChange Foreign(string? openId, string transaction, int added) =>
            new("Family1", [transaction], added, 1, 0, false) { OpenId = openId, DocumentKey = openId == null ? null : "family:" + openId };
        var others = WriteReceipts.Others([Foreign("open-2", "Add type", 2), Foreign("open-2", "Rename type", 0), Foreign(null, "Unknown edit", 1)],
            openId => openId == null ? null : true);
        Assert.That(others, Is.EqualTo(new OtherDocumentChange[] {
            new("family:open-2", "open-2", "Family1", ["Add type", "Rename type"], 2, 2, 0, true),
            new(null, null, "Family1", ["Unknown edit"], 1, 1, 0, null)
        }).Using<OtherDocumentChange>((left, right) => left with { Transactions = right.Transactions } == right
            && left.Transactions.SequenceEqual(right.Transactions)));
    }

    [Test]
    public void The_list_is_cut_at_the_bound_and_the_total_and_unknown_count_everything() {
        var seen = Enumerable.Range(1, WriteReceipts.Bound + 5).Select(id => new WriteElement(id, id % 2 == 0 ? $"u-{id}" : null)).ToArray();
        var added = WriteReceipts.Net([new(seen, [], [])], Feed()).Added;
        Assert.Multiple(() => {
            Assert.That(added.Elements, Has.Count.EqualTo(WriteReceipts.Bound));
            Assert.That(added.Total, Is.EqualTo(WriteReceipts.Bound + 5));
            Assert.That(added.Unknown, Is.EqualTo(1003));
        });
    }

    [Test]
    public void Kept_is_unknown_when_uncertain_false_after_rollback_and_true_only_with_a_commit_or_a_finished_run() =>
        Assert.Multiple(() => {
            Assert.That(WriteReceipts.Kept(uncertain: true, rolledBack: false, committed: true, finished: true), Is.Null);
            Assert.That(WriteReceipts.Kept(uncertain: false, rolledBack: true, committed: true, finished: true), Is.False);
            Assert.That(WriteReceipts.Kept(uncertain: false, rolledBack: false, committed: true, finished: false), Is.True,
                "a commit survives a script that then failed");
            Assert.That(WriteReceipts.Kept(uncertain: false, rolledBack: false, committed: false, finished: false), Is.False);
            Assert.That(WriteReceipts.Kept(uncertain: false, rolledBack: false, committed: false, finished: true), Is.True);
        });

    [Test]
    public void An_operation_reply_carries_the_record_whole_and_the_old_counts_shape_is_refused() {
        var (added, modified, deleted, gap) = WriteReceipts.Net([new(Live(10), Live(5), [40])], Feed(Deleted([40], [null])));
        var record = new WriteReceipt(added, modified, deleted, ["Pe Write Room Fields"], true, "Committed: 1 added, 1 modified, 1 deleted.",
            gap, State, State with { Basis = Opened with { Revision = 8 } },
            [new(Guid.Parse("11111111-2222-4333-8444-555555555555"), "Warning", "Elements were unjoined.",
                [new(5, "u-5"), new(4102, null)], WriteFailureFate.Dismissed, null)]);
        var json = JObject.Parse(JsonConvert.SerializeObject(new { touched = new Touched.Wrote(record) }, Pe.Shared.RevitData.Serialization.RevitDataJson.Wire));
        var read = (Touched.Wrote)json["touched"]!.ToObject<Touched>()!;
        Assert.Multiple(() => {
            Assert.That((string?)json["touched"]!["record"]!["deleted"]!["elements"]![0]!["uniqueId"], Is.Null);
            Assert.That((int?)json["touched"]!["record"]!["deleted"]!["unknown"], Is.EqualTo(1));
            Assert.That((string?)json["touched"]!["record"]!["failures"]![0]!["fate"], Is.EqualTo("Dismissed"));
            Assert.That(Enum.GetNames(typeof(WriteFailureFate)), Is.EqualTo(new[] { "Dismissed", "Resolved", "Rejected" }));
            Assert.That((long?)json["touched"]!["record"]!["after"]!["basis"]!["revision"], Is.EqualTo(8));
            Assert.That(JsonConvert.SerializeObject(read.Record), Is.EqualTo(JsonConvert.SerializeObject(record)));
            Assert.That(() => JObject.Parse("""{"kind":"wrote","transactions":["t"],"added":1,"modified":0,"deleted":0}""").ToObject<Touched>(),
                Throws.TypeOf<JsonSerializationException>());
        });
    }

    private static bool Same(WriteElements left, WriteElements right) =>
        left.Total == right.Total && left.Unknown == right.Unknown && left.Elements.SequenceEqual(right.Elements);
}
