namespace Pe.Revit.Extensions.ProjDocument;

public sealed record LoadedFamily(string Name, long Id, bool Editable, string Category);

public sealed record FamilyNameResolution(string Name, long? FamilyId, string? Code = null, string? Message = null);

// FOOTGUN: Revit replaces the Family element on reload after an edit, so the old element ID no longer identifies the family.
public static class ProjectFamilies {
    public static IReadOnlyList<(string Code, string Message)> RequestRefusals(IReadOnlyList<string> names) =>
        names.Count == 0
            ? [("family-names-empty", "Name at least one family.")]
            : names.GroupBy(name => name, StringComparer.Ordinal).Where(g => g.Count() > 1)
                .Select(g => ("family-name-duplicate", $"'{g.Key}' is named more than once.")).ToList();

    public static IReadOnlyList<FamilyNameResolution> ResolveByName(this Document document, IReadOnlyList<string> names) =>
        Resolve(new FilteredElementCollector(document).OfClass(typeof(Family)).Cast<Family>()
            .Select(f => new LoadedFamily(f.Name, f.Id.Value(), f.IsEditable && !f.IsInPlace, f.FamilyCategory?.Name ?? "no category")), names);

    public static IReadOnlyList<FamilyNameResolution> Resolve(IEnumerable<LoadedFamily> loaded, IReadOnlyList<string> names) {
        var byName = loaded.ToLookup(f => f.Name, StringComparer.Ordinal);
        return names.Select(name => byName[name].ToList() switch {
            [] => new FamilyNameResolution(name, null, "family-not-found", $"No loaded family named '{name}'."),
            [{ Editable: false }] => new FamilyNameResolution(name, null, "family-not-editable", $"'{name}' cannot be edited (in-place/system)."),
            [var one] => new FamilyNameResolution(name, one.Id),
            var many => new FamilyNameResolution(name, null, "family-name-ambiguous",
                $"'{name}' matches {many.Count} families ({string.Join(", ", many.Select(f => f.Category).OrderBy(c => c, StringComparer.Ordinal))}).")
        }).ToList();
    }
}
