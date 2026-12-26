using Pe.Revit.DocumentData.Families.Loaded.Models;
using Pe.Revit.DocumentData.Parameters;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.DocumentData.Families.Loaded.Collectors;

internal static class LoadedFamiliesCollectorSupport {
    public static (Dictionary<long, int> ByFamily, Dictionary<long, int> BySymbol) GetPlacedInstanceCounts(Document doc) {
        var byFamily = new Dictionary<long, int>();
        var bySymbol = new Dictionary<long, int>();
        foreach (var instance in new FilteredElementCollector(doc).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()) {
            var symbol = instance.Symbol;
            if (symbol?.Family == null) continue;
            var familyId = symbol.Family.Id.Value();
            var symbolId = symbol.Id.Value();
            byFamily[familyId] = byFamily.TryGetValue(familyId, out var fc) ? fc + 1 : 1;
            bySymbol[symbolId] = bySymbol.TryGetValue(symbolId, out var sc) ? sc + 1 : 1;
        }
        return (byFamily, bySymbol);
    }

    public static IEnumerable<CollectedLoadedFamilyRecord> ApplyFilter(
        IEnumerable<CollectedLoadedFamilyRecord> families,
        LoadedFamiliesFilter? filter
    ) {
        if (filter == null)
            return families;

        var selectedFamilyNames = ToFilterSet(filter.FamilyNames);
        var selectedCategoryNames = ToFilterSet(filter.CategoryNames);

        return families.Where(family => MatchesFilter(family, filter, selectedFamilyNames, selectedCategoryNames));
    }

    public static CollectedLoadedFamilyRecord MapProjectFamily(ProjectLoadedFamilyRecord record) =>
        new() {
            FamilyId = record.FamilyId,
            FamilyUniqueId = record.FamilyUniqueId,
            FamilyName = record.FamilyName,
            CategoryName = record.CategoryName,
            PlacedInstanceCount = record.PlacedInstanceCount,
            Types = record.Types
                .Select(type => new CollectedLoadedFamilyTypeRecord(
                    type.TypeName,
                    type.TypeId,
                    type.TypeUniqueId,
                    type.PlacedInstanceCount
                ))
                .OrderBy(type => type.TypeName, StringComparer.Ordinal)
                .ToList(),
            Parameters = record.Parameters
                .Select(parameter => MapProjectParameter(record, parameter))
                .OrderBy(parameter => parameter.Name, StringComparer.OrdinalIgnoreCase)
                .ThenByDescending(parameter => parameter.IsInstance)
                .ToList(),
            Issues = record.Issues.Select(MapProjectIssue).ToList()
        };

    public static CollectedIssue MapProjectIssue(ProjectLoadedFamilyIssue issue) =>
        new(
            issue.Code,
            issue.Severity switch {
                ProjectLoadedFamilyIssueSeverity.Info => CollectedIssueSeverity.Info,
                ProjectLoadedFamilyIssueSeverity.Warning => CollectedIssueSeverity.Warning,
                _ => CollectedIssueSeverity.Error
            },
            issue.Message,
            issue.FamilyName,
            issue.TypeName,
            issue.ParameterName
        );

    public static RevitDataIssue ToContractIssue(CollectedIssue issue) =>
        new(
            issue.Code,
            issue.Severity switch {
                CollectedIssueSeverity.Info => RevitDataIssueSeverity.Info,
                CollectedIssueSeverity.Warning => RevitDataIssueSeverity.Warning,
                _ => RevitDataIssueSeverity.Error
            },
            issue.Message,
            issue.FamilyName,
            issue.TypeName,
            issue.ParameterName
        );

    public static FormulaState ToContractFormulaState(CollectedFormulaState formulaState) =>
        formulaState switch {
            CollectedFormulaState.None => FormulaState.None,
            CollectedFormulaState.Present => FormulaState.Present,
            CollectedFormulaState.NotApplicable => FormulaState.NotApplicable,
            _ => FormulaState.Unknown
        };

    public static ExcludedParameterReason ToContractExcludedReason(CollectedExcludedParameterReason excludedReason) =>
        excludedReason switch {
            CollectedExcludedParameterReason.UnresolvedClassification => ExcludedParameterReason
                .UnresolvedClassification,
            CollectedExcludedParameterReason.ProjectObservedBuiltIn => ExcludedParameterReason.ProjectObservedBuiltIn,
            _ => ExcludedParameterReason.UnresolvedClassification
        };

    public static LoadedFamilyParameterKind ToContractParameterKind(CollectedParameterKind kind) =>
        kind switch {
            CollectedParameterKind.FamilyParameter => LoadedFamilyParameterKind.FamilyParameter,
            CollectedParameterKind.SharedParameter => LoadedFamilyParameterKind.SharedParameter,
            CollectedParameterKind.ProjectParameter => LoadedFamilyParameterKind.ProjectParameter,
            CollectedParameterKind.ProjectSharedParameter => LoadedFamilyParameterKind.ProjectSharedParameter,
            _ => LoadedFamilyParameterKind.Unknown
        };

    public static LoadedFamilyParameterPresence ToContractParameterPresence(CollectedParameterScope scope) =>
        scope switch {
            CollectedParameterScope.Family => LoadedFamilyParameterPresence.Family,
            CollectedParameterScope.FamilyAndProjectBinding => LoadedFamilyParameterPresence.FamilyAndProjectBinding,
            CollectedParameterScope.ProjectBindingOnly => LoadedFamilyParameterPresence.ProjectBindingOnly,
            _ => LoadedFamilyParameterPresence.Unresolved
        };

    public static string GetParameterKey(string name, bool isInstance) =>
        $"{name}|{isInstance}";

    public static bool IsVisibleInMatrix(CollectedFamilyParameterRecord parameter) =>
        parameter.Scope != CollectedParameterScope.Unresolved;

    private static CollectedFamilyParameterRecord MapProjectParameter(
        ProjectLoadedFamilyRecord family,
        ProjectLoadedFamilyParameter parameter
    ) {
        var definition = parameter.Definition;
        var dataTypeId = definition.DataTypeId;
        var groupTypeId = definition.GroupTypeId;
        return new CollectedFamilyParameterRecord {
            FamilyId = family.FamilyId,
            FamilyUniqueId = family.FamilyUniqueId,
            FamilyName = family.FamilyName,
            CategoryName = family.CategoryName,
            TypeNames = parameter.TypeNames.ToList(),
            Definition = definition with {
                DataTypeLabel = dataTypeId == null ? null : RevitLabelCatalog.GetLabelForSpec(new ForgeTypeId(dataTypeId)),
                GroupTypeLabel = groupTypeId == null ? null : RevitLabelCatalog.GetLabelForPropertyGroup(new ForgeTypeId(groupTypeId))
            },
            StorageType = parameter.StorageType.ToString(),
            Kind = CollectedParameterKind.Unknown,
            Scope = CollectedParameterScope.Unresolved,
            FormulaState = CollectedFormulaState.Unknown,
            Formula = null,
            ValuesByType = new Dictionary<string, string?>(parameter.ValuesByType, StringComparer.Ordinal),
            CellsByTypeUniqueId = new Dictionary<string, LoadedFamilyCellSnapshot>(
                parameter.CellsByTypeUniqueId,
                StringComparer.Ordinal
            ),
            ExcludedReason = null
        };
    }

    private static bool MatchesFilter(
        CollectedLoadedFamilyRecord family,
        LoadedFamiliesFilter filter,
        HashSet<string> selectedFamilyNames,
        HashSet<string> selectedCategoryNames
    ) {
        if (selectedFamilyNames.Count != 0 && !selectedFamilyNames.Contains(family.FamilyName))
            return false;

        if (!string.IsNullOrWhiteSpace(filter.FamilyNameContains) &&
            !family.FamilyName.Contains(filter.FamilyNameContains.Trim(), StringComparison.OrdinalIgnoreCase))
            return false;

        if (selectedCategoryNames.Count != 0 &&
            !selectedCategoryNames.Contains(family.CategoryName ?? string.Empty))
            return false;

        if (!string.IsNullOrWhiteSpace(filter.CategoryNameContains) &&
            !(family.CategoryName ?? string.Empty).Contains(filter.CategoryNameContains.Trim(), StringComparison.OrdinalIgnoreCase))
            return false;

        return filter.PlacementScope switch {
            LoadedFamilyPlacementScope.PlacedOnly => family.PlacedInstanceCount > 0,
            LoadedFamilyPlacementScope.UnplacedOnly => family.PlacedInstanceCount == 0,
            _ => true
        };
    }

    private static HashSet<string> ToFilterSet(IEnumerable<string>? values) =>
        values == null
            ? new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            : values
                .Where(value => !string.IsNullOrWhiteSpace(value))
                .Select(value => value.Trim())
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
}
