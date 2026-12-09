using System.Globalization;

namespace Pe.Revit.DocumentData.AgentContext;

internal sealed class ElementReferenceSearch(IReadOnlyList<string> tokens) {
    internal IReadOnlyList<long> ExactIds { get; } = tokens
        .Select(token => long.TryParse(token, NumberStyles.None, CultureInfo.InvariantCulture, out var id) ? id : 0)
        .Where(id => id > 0)
        .ToList();

    // Other resolver sources can add up to six points of contextual preference.
    internal int ExactScore => tokens.Count + 7;

    internal int TextScore(string metadata) =>
        tokens.All(token => metadata.Contains(token, StringComparison.OrdinalIgnoreCase)) ? tokens.Count : 0;
}
