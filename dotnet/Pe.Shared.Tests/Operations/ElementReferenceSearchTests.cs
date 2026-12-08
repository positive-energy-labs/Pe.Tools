using Pe.Revit.DocumentData.AgentContext;

namespace Pe.Shared.Tests.Operations;

[TestFixture]
public sealed class ElementReferenceSearchTests {
    [Test]
    public void Exact_IDs_parse_as_positive_longs_and_outscore_text_matches() {
        var search = new ElementReferenceSearch(["1", "1517852", "2147483648", "9223372036854775808", "vav"]);

        Assert.That(search.ExactIds, Is.EqualTo(new long[] { 1, 1517852, 2147483648 }));
        Assert.That(search.ExactScore, Is.GreaterThan(search.TextScore("1 1517852 2147483648 9223372036854775808 VAV")));
    }

    [Test]
    public void Text_matches_all_tokens_across_metadata_without_case_sensitivity() {
        var search = new ElementReferenceSearch(["unit", "ahu", "03"]);

        Assert.That(search.TextScore("Mechanical Equipment / Air Handling Unit / AHU-03"), Is.EqualTo(3));
        Assert.That(search.TextScore("Mechanical Equipment / Air Handling Unit / AHU-04"), Is.Zero);
    }
}
