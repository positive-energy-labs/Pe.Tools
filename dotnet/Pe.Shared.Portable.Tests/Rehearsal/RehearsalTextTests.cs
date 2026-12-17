using NUnit.Framework;
using Pe.Shared.HostContracts.Operations;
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

    /// <summary>Shaped like <c>PlacementRefusedException</c> (Pe.Revit.Placement, which this project cannot see).</summary>
    private sealed class PlacementLike(string message, Exception? inner = null) : InvalidOperationException(message, inner);

    private sealed class NoMessageConstructor() : Exception("fitting 900001 has no bounds");

    private static readonly string Created = RehearsalText.CreatedElement;

    [Test]
    public void A_redacted_failure_keeps_its_type_so_the_wire_keeps_its_verdict_and_code() {
        // E1 (lift3): a placement refusal stays a placement refusal, whatever its text said.
        var placement = new PlacementLike("COMMIT REFUSED (UNKNOWN: fitting 900001 has no bounds.)",
            new InvalidOperationException("raw inner 900001"));
        var redacted = RehearsalText.Redacted(placement, [Duct], [900001]);
        Assert.That(redacted, Is.TypeOf<PlacementLike>());
        Assert.That(redacted.Message, Is.EqualTo($"COMMIT REFUSED (UNKNOWN: fitting {Created} has no bounds.)"));
        Assert.That(redacted.InnerException, Is.Null, "an inner exception's text is unredacted: never carried");

        // A 4xx bridge refusal keeps its status and issues (the wire reads its verdict and code there).
        var bridge = BridgeOperationExceptions.Conflict($"duct {Duct} is locked",
            [BridgeOperationExceptions.Issue("$", "doc.stale-fence", "stale", null)]);
        var bridgeRedacted = (BridgeOperationException)RehearsalText.Redacted(bridge, [Duct], []);
        Assert.That(bridgeRedacted.StatusCode, Is.EqualTo(BridgeOperationExceptions.ConflictStatusCode));
        Assert.That(bridgeRedacted.Issues, Is.EqualTo(bridge.Issues));
        Assert.That(bridgeRedacted.Message, Is.EqualTo($"duct {Created} is locked"));

        // A stray cancellation stays a cancellation.
        var cancelled = RehearsalText.Redacted(new OperationCanceledException("stopped at 900001"), [], [900001]);
        Assert.That(cancelled, Is.TypeOf<OperationCanceledException>());
        Assert.That(cancelled.Message, Is.EqualTo($"stopped at {Created}"));
    }

    [Test]
    public void A_failure_naming_no_created_element_is_the_same_instance() {
        var error = new PlacementLike("COMMIT REFUSED (UNKNOWN: fitting 900007 has no bounds.)");
        Assert.That(RehearsalText.Redacted(error, [Duct], [900001]), Is.SameAs(error));
    }

    [Test]
    public void A_type_no_constructor_rebuilds_carries_its_name_as_the_code() {
        var redacted = RehearsalText.Redacted(new NoMessageConstructor(), [], [900001]);
        Assert.That(redacted, Is.TypeOf<RehearsalRedactedException>());
        Assert.That(((RehearsalRedactedException)redacted).OriginalType, Is.EqualTo(nameof(NoMessageConstructor)));
        Assert.That(redacted.Message, Is.EqualTo($"fitting {Created} has no bounds"));
    }

    [Test]
    public void The_log_line_names_type_redacted_message_and_stack_never_the_raw_message() {
        // L1 (lift3): the add-in log is served to Pea verbatim (logs.tail).
        Exception thrown;
        try {
            throw new PlacementLike($"fitting 900001 joins {Duct}");
        } catch (Exception ex) {
            thrown = ex;
        }
        var line = RehearsalText.ForLog(thrown, [Duct], [900001]);
        Assert.That(line, Does.StartWith($"{typeof(PlacementLike).FullName}: fitting {Created} joins {Created}"));
        Assert.That(line, Does.Contain(nameof(The_log_line_names_type_redacted_message_and_stack_never_the_raw_message)));
        Assert.That(line, Does.Not.Contain("900001").And.Not.Contain(Duct));
    }
}
