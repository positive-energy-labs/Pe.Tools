using System.Text.RegularExpressions;

namespace Pe.Shared.RevitData.Rehearsal;

/// <summary>
///     Free text about a rehearsal, on the one path where the host cannot re-spell it: a failed step's
///     exception, which carries no outcome and so no created set. An answer's text is re-spelled by the
///     host (<c>trial:&lt;run&gt;:…</c>); this only removes what the host would have re-spelled.
/// </summary>
public static class RehearsalText {
    /// <summary>What stands in for an element the trial created, which rollback has removed.</summary>
    public const string CreatedElement = "<element this rehearsal created>";

    /// <summary>
    ///     Replaces each exact created UniqueId (any letter case) and each exact, word-bounded created
    ///     ElementId token with <see cref="CreatedElement" />. Other numbers, and digits inside longer
    ///     tokens, stay as written.
    /// </summary>
    public static string RedactCreated(string text, IReadOnlyCollection<string> createdUniqueIds,
        IReadOnlyCollection<long> createdElementIds) {
        var uniqueIds = createdUniqueIds.Where(u => u.Length > 0).Select(Regex.Escape).ToArray();
        var elementIds = createdElementIds.Select(id => id.ToString(System.Globalization.CultureInfo.InvariantCulture))
            .ToArray();
        if (uniqueIds.Length == 0 && elementIds.Length == 0) return text;
        var alternatives = new List<string>();
        if (uniqueIds.Length > 0) alternatives.Add($"(?:{string.Join("|", uniqueIds)})");
        if (elementIds.Length > 0)
            alternatives.Add($@"(?<![\w.#-])(?:{string.Join("|", elementIds)})(?![\w-]|\.\d)");
        return Regex.Replace(text, string.Join("|", alternatives), CreatedElement,
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }
}
