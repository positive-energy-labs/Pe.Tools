using System.Text.RegularExpressions;

namespace Pe.Shared.RevitData;

public static class UnitValueGrouping {
    private static readonly Regex GroupedNumber = new(
        @"^\s*([+-]?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?)(?![0-9,.])([^,]*)$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant
    );

    private static readonly Regex ExponentPrefix = new(
        @"^[eE][+-]?\d",
        RegexOptions.Compiled | RegexOptions.CultureInvariant
    );

    public static bool TryStripThousandsCommas(string? text, bool dotDecimal, out string normalized) {
        normalized = string.Empty;
        if (!dotDecimal || text is null || string.IsNullOrWhiteSpace(text) || text.IndexOf(',') < 0) return false;
        var match = GroupedNumber.Match(text);
        if (!match.Success) return false;
        var rest = match.Groups[2].Value;
        if (ExponentPrefix.IsMatch(rest)) return false;
        normalized = match.Groups[1].Value.Replace(",", string.Empty) + rest;
        return true;
    }
}
