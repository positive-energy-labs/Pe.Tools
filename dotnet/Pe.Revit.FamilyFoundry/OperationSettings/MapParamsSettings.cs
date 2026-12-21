using Pe.Shared.StorageRuntime.FamilyFoundry;
using Pe.Revit.Extensions.FamDocument.SetValue;
using Pe.Revit.Extensions.FamManager;
using Pe.Shared.StorageRuntime.Json;
using System.ComponentModel;
using System.ComponentModel.DataAnnotations;

namespace Pe.Revit.FamilyFoundry.OperationSettings;

public class MapParamsSettings : IOperationSettings {
    [Description("List of parameter remapping rules")]
    [Required]
    [Includable(IncludableFragmentRoot.MappingData)]
    public List<MappingData> MappingData { get; init; } = [];

    [Description("Disable per-type fallback to speed up processing. Do not use outside of testing")]
    public bool DisablePerTypeFallback { get; init; } = false;

    public bool Enabled { get; init; } = true;

    public IReadOnlyDictionary<string, MappingData> GetMappingsByNewName() => this.MappingData
        .GroupBy(mapping => mapping.NewName, StringComparer.Ordinal)
        .ToDictionary(group => group.Key, group => {
            var first = group.First();
            if (group.Any(m => m.OnlyAddIfSourceExists != first.OnlyAddIfSourceExists || m.MappingStrategy != first.MappingStrategy))
                throw new InvalidOperationException($"Mapping target '{group.Key}' has conflicting conditional/coercion policies.");
            return new MappingData { NewName = group.Key, CurrNames = group.SelectMany(m => m.CurrNames).Distinct(StringComparer.Ordinal).ToList(),
                OnlyAddIfSourceExists = first.OnlyAddIfSourceExists, MappingStrategy = first.MappingStrategy,
                SourceValuesTreatedAsMissing = group.SelectMany(m => m.SourceValuesTreatedAsMissing).Distinct(StringComparer.Ordinal).ToList() };
        }, StringComparer.Ordinal);

    public IEnumerable<(MappingData Mapping, LogEntry Log)> GetIncompleteMappings(OperationContext groupContext) {
        var mappingsByNewName = this.GetMappingsByNewName();
        return groupContext.GetAllInComplete()
            .Where(entry => mappingsByNewName.ContainsKey(entry.Key))
            .Select(entry => (mappingsByNewName[entry.Key], entry.Value));
    }

    public List<FamilyParameter> GetRankedCurrParams(
        List<string> currNames,
        FamilyManager fm,
        FamilyProcessingContext? processingContext = null,
        bool includeEmpty = false
    ) {
        if (processingContext == null) {
            return [
                .. currNames
                    .Select(fm.FindParameter)
                    .OfType<FamilyParameter>()
                    .Where(p => {
                        try {
                            return !string.IsNullOrWhiteSpace(p.Definition.Name);
                        } catch {
                            return false;
                        }
                    })
            ];
        }

        var candidateSnapshots = currNames
            .Select(processingContext.FindParameterSnapshot)
            .OfType<ParameterSnapshot>()
            .Where(x => includeEmpty || x.GetTypesWithValue().Count > 0);

        var paramSnapshots = candidateSnapshots.ToList();
        if (paramSnapshots.Count == 0) return [];

        var deduplicated = paramSnapshots
            .GroupBy(GetValueSignature)
            .Select(g => g.First());

        var enumerable = deduplicated.ToList();
        if (enumerable.Count == 0) return [];

        return [
            .. enumerable
                .Select(x => (n: x.Name ?? string.Empty, c: x.GetTypesWithValue().Count))
                .Where(x => !string.IsNullOrWhiteSpace(x.n))
                .OrderByDescending(x => x.c)
                .ThenBy(x => currNames.IndexOf(x.n))
                .Select(x => fm.FindParameter(x.n))
                .OfType<FamilyParameter>()
                .Where(p => {
                    try {
                        return !string.IsNullOrWhiteSpace(p.Definition.Name);
                    } catch {
                        return false;
                    }
                })
        ];
    }

    private static string GetValueSignature(ParameterSnapshot? snapshot) {
        if (snapshot == null) return string.Empty;
        if (!string.IsNullOrWhiteSpace(snapshot.Formula)) return $"FORMULA:{snapshot.Formula}";

        var sortedValues = snapshot.ValuesPerType
            .OrderBy(kv => kv.Key)
            .Select(kv => $"{kv.Key}:{kv.Value ?? "NULL"}");
        return string.Join("|", sortedValues);
    }
}

public class MappingData {
    [Description("Current parameter names to map from (ordered by priority)")]
    [Required]
    public List<string> CurrNames { get; set; } = [];

    [Description("New parameter name to map to")]
    [Required]
    public required string NewName { get; init; }

    [Description("If true, only add the target parameter when at least one current source parameter already exists in the family.")]
    public bool OnlyAddIfSourceExists { get; init; } = false;

    [Description(
        "Coercion strategy to use for the remapping. CoerceByStorageType will be used when none is specified.")]
    public string MappingStrategy { get; init; } = nameof(Pe.Shared.RevitData.Families.MappingStrategy.CoerceByStorageType);

    [Description("Exact source string values treated as missing for this mapping.")]
    public List<string> SourceValuesTreatedAsMissing { get; init; } = [];
}
