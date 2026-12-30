namespace Pe.Shared.RevitData;

public static class RibbonCommandCatalog {
    public static bool KeepItem(bool hasChildren, bool isBuiltIn) => !hasChildren || isBuiltIn;

    public static IReadOnlyList<T> Merge<T>(
        IEnumerable<T> quickAccess, IEnumerable<T> fileMenu, IEnumerable<T> ribbonTabs, IEnumerable<T> fallbacks,
        Func<T, string> getId, Func<T, bool> isEnabled, Func<T, T, T>? enrich = null
    ) {
        var primary = Dedupe(fileMenu.Concat(ribbonTabs));
        var seen = new HashSet<string>(primary.Select(getId), StringComparer.Ordinal);
        var fallbackList = Dedupe(fallbacks);
        var byFallback = fallbackList.ToDictionary(getId, StringComparer.Ordinal);
        var merged = Dedupe(quickAccess).Where(i => seen.Add(getId(i)))
            .Select(i => enrich is not null && byFallback.TryGetValue(getId(i), out var fb) ? enrich(i, fb) : i)
            .ToList();
        merged.AddRange(fallbackList.Where(fb => seen.Add(getId(fb))));
        merged.AddRange(primary);
        return merged;

        List<T> Dedupe(IEnumerable<T> items) => items.Where(i => !string.IsNullOrWhiteSpace(getId(i)))
            .GroupBy(getId, StringComparer.Ordinal).Select(g => g.FirstOrDefault(isEnabled) ?? g.First()).ToList();
    }
}
