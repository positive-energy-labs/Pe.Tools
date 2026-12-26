using System.Globalization;
using Pe.Revit.DocumentData.Parameters;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
namespace Pe.Revit.DocumentData.Families.Loaded.Collectors;

public static class ProjectLoadedFamilyCollector {
    public static IReadOnlyList<ProjectLoadedFamilyRecord> Collect(
        Document doc,
        HashSet<string>? selectedFamilyNames = null,
        HashSet<long>? selectedFamilyIds = null,
        Action<ProjectLoadedFamilyRecord, TimeSpan>? onFamilyCollected = null
    ) {
        if (doc == null)
            throw new ArgumentNullException(nameof(doc));
        if (doc.IsFamilyDocument)
            return [];

        selectedFamilyNames ??= new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var families = GetSelectedFamilies(doc, selectedFamilyNames, selectedFamilyIds);
        if (families.Count == 0)
            return [];

        using var context = LoadedFamiliesTempPlacementEngine.CreateEvaluationContext(
            doc,
            families.Select(family => family.Id.Value()).ToHashSet()
        );
        context.BeginTransaction("Collect Loaded Family Parameter Values");

        try {
            LoadedFamiliesTempPlacementEngine.PlaceOneTempInstancePerPlaceableSymbol(context);
            return CollectFromPlacedInstances(context, onFamilyCollected);
        } finally {
            context.RollBackTransaction();
        }
    }

    public static IReadOnlyList<ProjectLoadedFamilyRecord> CollectFromPlacedInstances(
        LoadedFamiliesMatrixEvaluationContext context,
        Action<ProjectLoadedFamilyRecord, TimeSpan>? onFamilyCollected = null
    ) {
        if (context == null)
            throw new ArgumentNullException(nameof(context));

        var (placedByFamily, placedBySymbol) = LoadedFamiliesCollectorSupport.GetPlacedInstanceCounts(context.ProjectDocument);
        var records = context.Families.ToDictionary(
            family => family.Id.Value(),
            family => CreateFamilyRecord(family, placedByFamily, placedBySymbol)
        );

        foreach (var family in context.Families) {
            if (!records.TryGetValue(family.Id.Value(), out var familyRecord))
                continue;

            var stopwatch = Stopwatch.StartNew();
            CollectFamilyValuesFromContext(context, family, familyRecord);
            onFamilyCollected?.Invoke(familyRecord, stopwatch.Elapsed);
        }

        return records.Values
            .OrderBy(record => record.FamilyName, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    private static List<Family> GetSelectedFamilies(
        Document doc,
        HashSet<string> selectedFamilyNames,
        HashSet<long>? selectedFamilyIds
    ) {
        var includeAllFamilies = selectedFamilyNames.Count == 0;
        var includeAllFamilyIds = selectedFamilyIds == null || selectedFamilyIds.Count == 0;

        return new FilteredElementCollector(doc)
            .OfClass(typeof(Family))
            .Cast<Family>()
            .Where(family => !family.IsInPlace)
            .Where(family => !string.IsNullOrWhiteSpace(family.Name))
            .Where(family => includeAllFamilyIds || selectedFamilyIds!.Contains(family.Id.Value()))
            .Where(family => includeAllFamilies || selectedFamilyNames.Contains(family.Name))
            .OrderBy(family => family.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    private static ProjectLoadedFamilyRecord CreateFamilyRecord(
        Family family,
        IReadOnlyDictionary<long, int> placedByFamily,
        IReadOnlyDictionary<long, int> placedBySymbol
    ) {
        var types = GetAllSymbols(family)
            .Select(symbol => new ProjectLoadedFamilyType(
                symbol.Id.Value(),
                symbol.UniqueId,
                symbol.Name,
                placedBySymbol.TryGetValue(symbol.Id.Value(), out var symbolCount) ? symbolCount : 0))
            .OrderBy(type => type.TypeName, StringComparer.Ordinal)
            .ToList();

        return new ProjectLoadedFamilyRecord {
            FamilyId = family.Id.Value(),
            FamilyUniqueId = family.UniqueId,
            FamilyName = family.Name,
            CategoryName = family.FamilyCategory?.Name,
            PlacedInstanceCount = placedByFamily.TryGetValue(family.Id.Value(), out var count) ? count : 0,
            Types = types
        };
    }

    private static void CollectFamilyValuesFromContext(
        LoadedFamiliesMatrixEvaluationContext context,
        Family family,
        ProjectLoadedFamilyRecord familyRecord
    ) {
        var familyTypeNames = familyRecord.Types
            .Select(type => type.TypeName)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        var parameterIndex = new Dictionary<string, ProjectLoadedFamilyParameter>(StringComparer.Ordinal);

        if (context.SymbolsByFamilyId.TryGetValue(family.Id.Value(), out var symbols)) {
            foreach (var symbol in symbols) {
                CollectElementParameters(symbol, symbol, false, familyRecord, familyTypeNames, parameterIndex);
                if (context.TempPlacementsBySymbolId.TryGetValue(symbol.Id.Value(), out var placement))
                    CollectElementParameters(placement.Instance, symbol, true, familyRecord, familyTypeNames, parameterIndex);
            }
        }

        if (context.IssuesByFamilyId.TryGetValue(family.Id.Value(), out var issues))
            familyRecord.Issues.AddRange(issues);

        familyRecord.Parameters = familyRecord.Parameters
            .OrderBy(parameter => parameter.Identity.Name, StringComparer.OrdinalIgnoreCase)
            .ThenByDescending(parameter => parameter.IsInstance)
            .ToList();
    }

    private static void CollectElementParameters(
        Element source,
        FamilySymbol symbol,
        bool isInstance,
        ProjectLoadedFamilyRecord familyRecord,
        IReadOnlyList<string> familyTypeNames,
        Dictionary<string, ProjectLoadedFamilyParameter> parameterIndex
    ) {
        var projectUnits = source.Document.GetUnits();
        foreach (var parameter in source.Parameters.OfType<Parameter>().Where(p => p.Definition != null)) {
            var collected = GetOrCreateCollectedParameter(parameter, isInstance, familyRecord, familyTypeNames, parameterIndex);
            var displayValue = GetParameterValueString(parameter, source.Document);
            var spec = parameter.Definition.GetDataType();
            collected.ValuesByType[symbol.Name] = displayValue;
            collected.CellsByTypeUniqueId[symbol.UniqueId] = new LoadedFamilyCellSnapshot(
                parameter.Id.Value(),
                isInstance ? "instance" : "type",
                GetRawValue(parameter),
                parameter.IsReadOnly,
                parameter.HasValue,
                displayValue,
                MeasuredUnitReader.Read(projectUnits, spec),
                NormalizeForgeTypeId(spec),
                ParameterIdentityFactory.FromParameter(parameter));
        }
    }

    private static string? GetRawValue(Parameter parameter) =>
        parameter.StorageType switch {
            StorageType.String => parameter.AsString(),
            StorageType.Integer => parameter.AsInteger().ToString(CultureInfo.InvariantCulture),
            StorageType.Double => parameter.AsDouble().ToString("G17", CultureInfo.InvariantCulture),
            StorageType.ElementId => parameter.AsElementId()?.Value().ToString(CultureInfo.InvariantCulture),
            _ => null
        };

    private static ProjectLoadedFamilyParameter GetOrCreateCollectedParameter(
        Parameter parameter,
        bool isInstance,
        ProjectLoadedFamilyRecord familyRecord,
        IReadOnlyList<string> familyTypeNames,
        Dictionary<string, ProjectLoadedFamilyParameter> parameterIndex
    ) {
        var identity = ParameterIdentityFactory.FromParameter(parameter);
        var indexKey = $"{identity.Key}|{isInstance}";
        if (parameterIndex.TryGetValue(indexKey, out var existing))
            return existing;

        var definition = parameter.Definition ?? throw new InvalidOperationException("Parameter.Definition is null.");
        var created = new ProjectLoadedFamilyParameter {
            Definition = new ParameterDefinitionDescriptor(
                identity,
                isInstance,
                NormalizeForgeTypeId(definition.GetDataType()),
                null,
                NormalizeForgeTypeId(definition.GetGroupTypeId()),
                null
            ),
            StorageType = ToRequestedParameterStorageType(parameter.StorageType),
            TypeNames = familyTypeNames.ToList(),
            ValuesByType =
                familyTypeNames.ToDictionary(typeName => typeName, _ => (string?)null, StringComparer.Ordinal)
        };

        familyRecord.Parameters.Add(created);
        parameterIndex[indexKey] = created;
        return created;
    }

    private static string? GetParameterValueString(Parameter parameter, Document doc) {
        if (!parameter.HasValue)
            return null;

        return parameter.StorageType switch {
            StorageType.String => parameter.AsString(),
            StorageType.Integer => GetIntegerValueString(parameter),
            StorageType.Double => parameter.AsValueString(),
            StorageType.ElementId => GetElementIdValueString(parameter, doc),
            _ => null
        };
    }

    private static string GetIntegerValueString(Parameter parameter) {
        var intValue = parameter.AsInteger();
        var dataType = parameter.Definition.GetDataType();
        if (dataType == SpecTypeId.Boolean.YesNo)
            return intValue == 1 ? "Yes" : "No";

        return intValue.ToString();
    }

    private static string? GetElementIdValueString(Parameter parameter, Document doc) {
        var elementId = parameter.AsElementId();
        if (elementId == null || elementId == ElementId.InvalidElementId)
            return null;

        var element = doc.GetElement(elementId);
        if (element != null)
            return $"{element.Name} [ID:{elementId.Value()}]";

        return $"[ID:{elementId.Value()}]";
    }

    private static string? NormalizeForgeTypeId(ForgeTypeId forgeTypeId) =>
        string.IsNullOrWhiteSpace(forgeTypeId?.TypeId) ? null : forgeTypeId.TypeId;

    private static RequestedParameterStorageType ToRequestedParameterStorageType(StorageType storageType) =>
        storageType switch {
            StorageType.String => RequestedParameterStorageType.String,
            StorageType.Integer => RequestedParameterStorageType.Integer,
            StorageType.Double => RequestedParameterStorageType.Double,
            StorageType.ElementId => RequestedParameterStorageType.ElementId,
            _ => RequestedParameterStorageType.None
        };

    private static List<FamilySymbol> GetAllSymbols(Family family) {
        var symbolIds = family.GetFamilySymbolIds();
        if (symbolIds == null || symbolIds.Count == 0)
            return [];

        return symbolIds
            .Select(id => family.Document.GetElement(id) as FamilySymbol)
            .Where(symbol => symbol != null)
            .Cast<FamilySymbol>()
            .ToList();
    }
}
