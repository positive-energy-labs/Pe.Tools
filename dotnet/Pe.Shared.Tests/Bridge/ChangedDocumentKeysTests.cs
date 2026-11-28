using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Shared.HostContracts.Bridge;

namespace Pe.Shared.Tests.Bridge;

/// <summary>The invalidation buffer holds SDK keys (ADR 0060) and names open ids only for the wire, across a re-key.</summary>
[TestFixture]
public sealed class ChangedDocumentKeysTests {
    private static readonly DocumentKey Draft = new("project:unsaved:draft-1");
    private static readonly DocumentKey Saved = new("project:file:c:/saved.rvt");

    private static BridgeDocumentSnapshot Row(DocumentKey key, string openId) =>
        new(openId, "Office", null, false, true, null, Key: key.Value);

    [Test]
    public void A_drain_names_only_changed_documents_the_cut_holds_and_empties_the_set() {
        var changed = new ChangedDocumentKeys();
        changed.Changed(Saved);
        changed.Changed(new DocumentKey("project:file:c:/closed.rvt"));
        var roster = new[] { Row(Saved, "open-1"), Row(Draft, "open-2") };
        Assert.That(changed.Drain(roster), Is.EqualTo(new[] { "open-1" }));
        Assert.That(changed.Drain(roster), Is.Empty);
    }

    [Test]
    public void A_change_before_a_re_key_follows_it_into_the_cut_that_publishes_the_new_key() {
        var changed = new ChangedDocumentKeys();
        changed.Changed(Draft);
        changed.Rekeyed(Draft, Saved);
        Assert.That(changed.Drain([Row(Saved, "open-1")]), Is.EqualTo(new[] { "open-1" }));
    }

    [Test]
    public void A_change_after_a_re_key_is_read_under_the_old_key_while_the_cut_still_names_it() {
        var changed = new ChangedDocumentKeys();
        changed.Rekeyed(Draft, Saved);
        changed.Changed(Saved);
        Assert.That(changed.Drain([Row(Draft, "open-1")]), Is.EqualTo(new[] { "open-1" }), "the SDK cut has not settled the save yet");
        changed.Changed(Draft);
        Assert.That(changed.Drain([Row(Saved, "open-1")]), Is.EqualTo(new[] { "open-1" }), "the queued re-key is applied before the cut that publishes the new key");
    }
}
