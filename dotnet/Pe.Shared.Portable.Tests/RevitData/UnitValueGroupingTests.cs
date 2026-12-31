using Pe.Shared.RevitData;

namespace Pe.Shared.Portable.Tests.RevitData;

[TestFixture]
public sealed class UnitValueGroupingTests {
    [TestCase("1,200", "1200")]
    [TestCase("12,345.5", "12345.5")]
    [TestCase("1,234,567", "1234567")]
    [TestCase("1,234,567.89", "1234567.89")]
    [TestCase("-1,200", "-1200")]
    [TestCase("+12,345.5", "+12345.5")]
    [TestCase("  1,200  ", "1200  ")]
    [TestCase("1,200 L/s", "1200 L/s")]
    [TestCase("12,345.5 CFM", "12345.5 CFM")]
    [TestCase("1,200.25 in-wg", "1200.25 in-wg")]
    [TestCase("1,200' - 6\"", "1200' - 6\"")]
    [TestCase("1,200L/s", "1200L/s")]
    public void Well_formed_thousands_groups_are_stripped_in_dot_decimal_projects(
        string input,
        string expected
    ) {
        var stripped = UnitValueGrouping.TryStripThousandsCommas(input, dotDecimal: true, out var normalized);
        Assert.Multiple(() => {
            Assert.That(stripped, Is.True);
            Assert.That(normalized, Is.EqualTo(expected));
        });
    }

    [TestCase("1,20")]
    [TestCase("1,2,3")]
    [TestCase("1,200,3")]
    [TestCase("1,200,34")]
    [TestCase("1234,567")]
    [TestCase("1,2000")]
    [TestCase("0,200")]
    [TestCase("01,200")]
    [TestCase(",200")]
    [TestCase("1,200,")]
    [TestCase("1,,200")]
    [TestCase("1.2,345")]
    [TestCase("1,200.5,000")]
    [TestCase("1,200, 300")]
    [TestCase("1,200.")]
    [TestCase("1,200e3")]
    [TestCase("1200")]
    [TestCase("=1,200 + 100")]
    [TestCase("")]
    [TestCase("   ")]
    public void Malformed_or_plain_values_are_not_stripped(string input) {
        var stripped = UnitValueGrouping.TryStripThousandsCommas(input, dotDecimal: true, out var normalized);
        Assert.Multiple(() => {
            Assert.That(stripped, Is.False);
            Assert.That(normalized, Is.Empty);
        });
    }

    [TestCase("1,200")]
    [TestCase("12,345.5")]
    [TestCase("1,200 L/s")]
    public void Comma_decimal_projects_never_strip_commas(string input) {
        var stripped = UnitValueGrouping.TryStripThousandsCommas(input, dotDecimal: false, out var normalized);
        Assert.Multiple(() => {
            Assert.That(stripped, Is.False);
            Assert.That(normalized, Is.Empty);
        });
    }
}
