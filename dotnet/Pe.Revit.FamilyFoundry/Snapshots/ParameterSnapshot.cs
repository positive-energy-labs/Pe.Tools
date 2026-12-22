using Pe.Revit.SettingsRuntime.Json.RevitTypes;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.ComponentModel;
using System.ComponentModel.DataAnnotations;

namespace Pe.Revit.FamilyFoundry.Snapshots;

public record ParameterSnapshot : RevitParameterDefinition {
    public string? Formula { get; init; } = null;

    public Dictionary<string, string?> ValuesPerType { get; init; } = new(StringComparer.Ordinal);

    public new bool IsBuiltIn { get; init; } = false;
    public new Guid? SharedGuid { get; init; } = null;
    public StorageType StorageType { get; init; }

    public static ParameterSnapshot FromCanonical(FamilyParameterSnapshot canonical) => new() {
        Definition = canonical.Definition,
        Formula = canonical.Formula,
        ValuesPerType = canonical.ValuesPerType.ToDictionary(
            pair => pair.Key,
            pair => pair.Value,
            StringComparer.Ordinal),
        IsBuiltIn = canonical.Definition.Identity.BuiltInParameterId.HasValue,
        SharedGuid = Guid.TryParse(canonical.Definition.Identity.SharedGuid, out var sharedGuid)
            ? sharedGuid
            : null,
        StorageType = Enum.TryParse<StorageType>(canonical.StorageType, out var storageType)
            ? storageType
            : StorageType.None
    };

    public FamilyParameterSnapshot ToCanonical() => new(
        this.Definition,
        this.IsShared ? LoadedFamilyParameterKind.SharedParameter : LoadedFamilyParameterKind.FamilyParameter,
        LoadedFamilyParameterPresence.Family,
        this.StorageType.ToString(),
        string.IsNullOrWhiteSpace(this.Formula) ? FormulaState.None : FormulaState.Present,
        this.Formula,
        new Dictionary<string, string?>(this.ValuesPerType, StringComparer.Ordinal)
    );

    public string? TryGetUniformValueOrFormula() =>
        !string.IsNullOrWhiteSpace(this.Formula)
            ? this.Formula
            : this.TryGetUniformNonEmptyValue();

    public bool HasValueForAllTypes() {
        if (this is null) return false;
        var familyTypes = this.ValuesPerType.Count;
        if (familyTypes == 0) return false;
        return familyTypes == this.GetTypesWithValue().Count;
    }

    public List<string> GetTypesWithValue() {
        if (this is null) return [];

        return string.IsNullOrWhiteSpace(this.Formula)
            ? [
                .. this.ValuesPerType
                    .Where(kv => !string.IsNullOrWhiteSpace(kv.Value))
                    .Select(kv => kv.Key)
            ]
            : [.. this.ValuesPerType.Keys];
    }

    public PerTypeAssignmentRow? ProjectToPerTypeAssignmentRow() {
        if (!string.IsNullOrWhiteSpace(this.Formula)) return null;

        var nonNullValues = this.ValuesPerType
            .Where(kv => !string.IsNullOrWhiteSpace(kv.Key) && !string.IsNullOrWhiteSpace(kv.Value))
            .ToDictionary(kv => kv.Key, kv => kv.Value!, StringComparer.Ordinal);

        if (nonNullValues.Count == 0) return null;
        if (nonNullValues.Values.Distinct(StringComparer.Ordinal).Count() == 1) return null;

        var row = new PerTypeAssignmentRow { Parameter = this.Name };
        foreach (var kv in nonNullValues)
            row.ValuesByType[kv.Key] = kv.Value;
        return row;
    }

    public GlobalParamAssignment? ProjectToGlobalAssignment() {
        var valueOrFormula = this.TryGetUniformValueOrFormula();
        if (string.IsNullOrWhiteSpace(valueOrFormula))
            return null;

        return new GlobalParamAssignment {
            Parameter = this.Name,
            Kind = !string.IsNullOrWhiteSpace(this.Formula) ? ParamAssignmentKind.Formula : ParamAssignmentKind.Value,
            Value = valueOrFormula
        };
    }

    private string? TryGetUniformNonEmptyValue() {
        var distinctValues = this.ValuesPerType.Values
            .Where(v => !string.IsNullOrWhiteSpace(v))
            .Distinct(StringComparer.Ordinal)
            .ToList();

        return distinctValues.Count == 1 ? distinctValues[0] : null;
    }
}

