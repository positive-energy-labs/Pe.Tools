using Pe.Revit.DocumentData.Parameters;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Schedules;

namespace Pe.Revit.DocumentData.Schedules.Collect;

internal static class ScheduleBindingResolver {

    public sealed record BindingColumn(
        int ColumnNumber,
        ScheduleField Field,
        string FieldName,
        MeasuredDisplayUnit? DisplayUnit
    );

    public static List<ScheduleCellBinding> ResolveRow(
        Document doc,
        IReadOnlyList<BindingColumn> columns,
        IReadOnlyList<Element> boundElements,
        ScheduleParameterResolutionCache resolutionCache,
        bool ambiguous
    ) => columns
        .Select(column => ResolveCell(doc, column, boundElements, resolutionCache, ambiguous))
        .ToList();

    private static ScheduleCellBinding ResolveCell(
        Document doc,
        BindingColumn column,
        IReadOnlyList<Element> boundElements,
        ScheduleParameterResolutionCache resolutionCache,
        bool ambiguous
    ) {
        var blocker = ClassifyBlocker(column.Field);
        if (blocker != ScheduleCellBindingBlocker.None)
            return Blocked(column.ColumnNumber, blocker);

        var parameterId = column.Field.GetSchedulableField().ParameterId;
        var resolved = new List<(Element Source, Parameter Parameter)>();
        foreach (var element in boundElements) {
            foreach (var source in ScheduleCollectorSupport.CollectParameterSourceElements(doc, element)) {
                if (column.Field.FieldType == ScheduleFieldType.ElementType && source is not ElementType) continue;
                var parameter = resolutionCache.Resolve(source, parameterId, column.FieldName);
                if (parameter == null || parameter.Id != parameterId)
                    continue;

                resolved.Add((source, parameter));
                break;
            }
        }

        if (resolved.Count != boundElements.Count)
            return Blocked(column.ColumnNumber, ScheduleCellBindingBlocker.ParameterNotFound);

        var targets = resolved.Select(item => ParameterTargets.Read(item.Source, item.Parameter, column.FieldName))
            .Distinct().OrderBy(item => item.ElementId).ThenBy(item => item.ParameterId).ToList();
        var first = resolved[0].Parameter;
        var rawValues = targets.Select(item => item.RawValue).ToList();
        if (ambiguous && targets.Count > 1)
            targets = targets.Select(target => target with {
                IsReadOnly = true,
                ReadOnlyReason = $"This itemized schedule cannot distinguish {boundElements.Count} possible owners. Add a unique column."
            }).ToList();
        var isReadOnly = targets.Any(item => item.IsReadOnly);
        return new ScheduleCellBinding(
            column.ColumnNumber,
            targets.Select(item => item.ElementId).Distinct().ToList(),
            ScheduleCollectorSupport.SafeGet(() => first.Definition?.Name) ?? column.FieldName,
            first.Id.Value(),
            ParameterTargets.StorageOf(first.StorageType),
            rawValues[0],
            ScheduleCollectorSupport.NullIfWhiteSpace(first.AsValueString())
                ?? ScheduleCollectorSupport.NullIfWhiteSpace(first.AsString()),
            IsTypeSource(resolved[0].Source, boundElements),
            !isReadOnly,
            targets,
            isReadOnly ? ScheduleCellBindingBlocker.ReadOnlyParameter : ScheduleCellBindingBlocker.None,
            HasMixedValues: rawValues.Distinct(StringComparer.Ordinal).Count() > 1,
            DisplayUnit: column.DisplayUnit
        );
    }

    private static ScheduleCellBindingBlocker ClassifyBlocker(ScheduleField field) {
        if (field.IsCalculatedField)
            return ScheduleCellBindingBlocker.CalculatedField;
        if (field.IsCombinedParameterField)
            return ScheduleCellBindingBlocker.CombinedParameterField;
        if (field.DisplayType != ScheduleFieldDisplayType.Standard)
            return ScheduleCellBindingBlocker.NonStandardDisplay;
        if (!field.HasSchedulableField)
            return ScheduleCellBindingBlocker.ParameterNotFound;
        return ScheduleCellBindingBlocker.None;
    }

    private static ScheduleCellBinding Blocked(int columnNumber, ScheduleCellBindingBlocker blocker) =>
        new(
            columnNumber,
            [],
            null,
            null,
            RequestedParameterStorageType.None,
            null,
            null,
            IsTypeParameter: false,
            IsEditable: false,
            Targets: [],
            blocker
        );

    private static bool IsTypeSource(Element source, IReadOnlyList<Element> boundElements) =>
        boundElements.All(element => element.Id.Value() != source.Id.Value());
}
