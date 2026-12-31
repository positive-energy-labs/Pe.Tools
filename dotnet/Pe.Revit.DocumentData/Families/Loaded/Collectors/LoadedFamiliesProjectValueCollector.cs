using Pe.Revit.DocumentData.Families.Loaded.Models;

namespace Pe.Revit.DocumentData.Families.Loaded.Collectors;

public static class LoadedFamiliesProjectValueCollector {
    internal static List<CollectedLoadedFamilyRecord> MergeCatalogMetadata(
        IReadOnlyList<CollectedLoadedFamilyRecord> catalogFamilies,
        IReadOnlyList<CollectedLoadedFamilyRecord> valueFamilies
    ) {
        var catalogById = catalogFamilies.ToDictionary(family => family.FamilyId);
        return valueFamilies
            .Select(family => {
                if (!catalogById.TryGetValue(family.FamilyId, out var catalogFamily))
                    return family;

                return family with {
                    FamilyUniqueId = catalogFamily.FamilyUniqueId,
                    FamilyName = catalogFamily.FamilyName,
                    CategoryName = catalogFamily.CategoryName,
                    PlacedInstanceCount = catalogFamily.PlacedInstanceCount,
                    Types = catalogFamily.Types,
                    Parameters = family.Parameters
                        .Select(parameter => parameter with {
                            FamilyId = catalogFamily.FamilyId,
                            FamilyUniqueId = catalogFamily.FamilyUniqueId,
                            FamilyName = catalogFamily.FamilyName,
                            CategoryName = catalogFamily.CategoryName
                        })
                        .ToList(),
                    Issues = catalogFamily.Issues.Concat(family.Issues).ToList()
                };
            })
            .OrderBy(family => family.FamilyName, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }
}
