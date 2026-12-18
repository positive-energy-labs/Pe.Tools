using Pe.Shared.RevitData.Placement;

namespace Pe.Shared.Portable.Tests.PlacementBuild;

/// <summary>
///     own-cut-astra-terminal-set: the placement owner decodes one typed intent once, before any transaction, and
///     the set it compares with <c>ExpectedTerminalIds</c> is the set it solves, rolls back and converts. Astra's
///     input: <c>branches.terminals = [55, "88"]</c> with expected <c>[55]</c>.
/// </summary>
public sealed class PlacementIntentTests {
    private static string Intent(string terminals) =>
        "{ \"name\": \"t\", \"level\": \"Level 1\", \"system\": \"Supply Air\", " +
        "\"trunk\": { \"ductType\": \"Rectangular Duct: Mitered Elbows / Taps\", \"size\": \"12x8\", \"elevationFt\": 9, \"from\": [0, 0], \"to\": [40, 0] }, " +
        "\"branches\": { \"terminals\": " + terminals + " } }";

    [Test]
    public void TerminalTokens_AreDecodedOnce_RefusingNonIntegers_AndTheExactSetIsCompared() {
        var mixed = Assert.Throws<PlacementIntentException>(() => PlacementIntent.Decode(Intent("[55, \"88\"]")),
            "a string terminal token is refused, never skipped while the solver reads it");
        Assert.That(mixed!.Message, Does.Contain("branches.terminals[1]"));

        foreach (var bad in new[] { "[55, 1.5]", "[55, null]", "[55, 0]", "[55, -3]", "[55, 55]", "[55, true]", "\"55\"", "{ \"a\": 55 }" })
            Assert.Throws<PlacementIntentException>(() => PlacementIntent.Decode(Intent(bad)), bad);

        var spec = PlacementIntent.Decode(Intent("[55, 88]"));
        Assert.That(spec.Terminals, Is.EqualTo(new long[] { 55, 88 }));
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets([55], spec.Terminals, "intent"),
            Does.Contain("[55]").And.Contain("[55, 88]"));
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets([88, 55], spec.Terminals, "intent"), Is.Null);
    }
}
