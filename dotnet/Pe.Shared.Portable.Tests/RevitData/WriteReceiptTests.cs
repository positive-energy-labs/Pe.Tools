using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;

namespace Pe.Shared.Portable.Tests.RevitData;

[TestFixture]
public sealed class WriteReceiptTests {
    private static readonly ModelStateRef State = new(
        new("project:file:local", "project:file:central", new("inc-1", "open-1", 0), 7),
        Guid.Parse("7d0e6d0a-3c56-4f0e-9d6b-0b1f1f7b2a10"), 12);

    private static WriteReceipt Receipt(IReadOnlyList<string>? borrowed) => new(State, State with { SaveNumber = 13 },
        new(false, "RolledBack",
            [new(Guid.Parse("11111111-2222-4333-8444-555555555555"), "Error", "Can't keep elements joined.",
                [new(4101, "a1b2-0004f2a1"), new(4102, null)], WriteFailureFate.Rejected, null),
             new(Guid.Parse("66666666-2222-4333-8444-555555555555"), "Error", "Elements were unjoined.",
                [new(4101, "a1b2-0004f2a1")], WriteFailureFate.Resolved, "UnjoinElements")],
            [new(4101, "a1b2-0004f2a1", "second.user")], borrowed),
        [], [new(4101, "a1b2-0004f2a1")], [new(4102, null)]);

    private static WriteReceipt Wire(WriteReceipt receipt) =>
        JsonConvert.DeserializeObject<WriteReceipt>(JsonConvert.SerializeObject(receipt))!;

    [Test]
    public void Unchecked_ownership_stays_null_and_checked_with_nothing_borrowed_stays_empty() {
        Assert.Multiple(() => {
            Assert.That(Wire(Receipt(null)).Outcome.NewlyBorrowed, Is.Null);
            Assert.That(Wire(Receipt([])).Outcome.NewlyBorrowed, Is.Empty);
            Assert.That(Wire(Receipt(["a1b2-0004f2a9"])).Outcome.NewlyBorrowed, Is.EqualTo(new[] { "a1b2-0004f2a9" }));
        });
    }

    [Test]
    public void An_unreadable_element_keeps_its_id_and_every_hold_names_its_user() {
        var read = Wire(Receipt(null));
        var failure = read.Outcome.Failures[0];
        Assert.Multiple(() => {
            Assert.That(failure.Elements, Is.EqualTo(new WriteElement[] { new(4101, "a1b2-0004f2a1"), new(4102, null) }));
            Assert.That(read.Deleted, Is.EqualTo(new WriteElement[] { new(4102, null) }));
            Assert.That(read.Outcome.HeldBy, Is.EqualTo(new WriteHold[] { new(4101, "a1b2-0004f2a1", "second.user") }));
            Assert.That(read.Before, Is.EqualTo(State));
            Assert.That(read.After.SaveNumber, Is.EqualTo(13));
        });
    }

    [Test]
    public void A_failure_fate_travels_in_the_sdk_words() {
        var failure = (JObject)JObject.Parse(JsonConvert.SerializeObject(Receipt(null)))["Outcome"]!["Failures"]![0]!;
        Assert.Multiple(() => {
            Assert.That(Enum.GetNames(typeof(WriteFailureFate)), Is.EqualTo(new[] { "Dismissed", "Resolved", "Rejected" }));
            Assert.That((string?)failure["Fate"], Is.EqualTo("Rejected"));
            Assert.That((string?)failure["Definition"], Is.EqualTo("11111111-2222-4333-8444-555555555555"));
            Assert.That(failure["Resolution"]!.Type, Is.EqualTo(JTokenType.Null));
            Assert.That(Wire(Receipt(null)).Outcome.Failures.Select(f => (f.Fate, f.Resolution)), Is.EqualTo(new (WriteFailureFate, string?)[] {
                (WriteFailureFate.Rejected, null), (WriteFailureFate.Resolved, "UnjoinElements")
            }));
        });
    }
}
