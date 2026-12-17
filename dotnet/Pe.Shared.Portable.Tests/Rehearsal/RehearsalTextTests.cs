using NUnit.Framework;
using Pe.Shared.RevitData.Rehearsal;

namespace Pe.Shared.Portable.Tests.Rehearsal;

public sealed class RehearsalTextTests {
    private const string Duct = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba1";

    [Test]
    public void A_failed_steps_message_names_no_created_element() {
        var redacted = RehearsalText.RedactCreated(
            $"Join failed at element 900001 (fitting 4294967297), duct {Duct.ToUpperInvariant()}.",
            [Duct], [900001, 4294967297]);
        Assert.That(redacted, Is.EqualTo(
            $"Join failed at element {RehearsalText.CreatedElement} (fitting {RehearsalText.CreatedElement}), duct {RehearsalText.CreatedElement}."));
    }

    [Test]
    public void Unrelated_numbers_and_longer_tokens_stay_as_written() {
        const string text = "Placed 2 of 3 elements; ids 9000011, 90000, 900001.5 and #900001 are not created ones.";
        Assert.That(RehearsalText.RedactCreated(text, [], [900001, 2000]), Is.EqualTo(text));
    }
}
