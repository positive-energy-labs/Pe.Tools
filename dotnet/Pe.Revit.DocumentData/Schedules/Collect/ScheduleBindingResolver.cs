using Pe.Revit.DocumentData.Parameters;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Schedules;

namespace Pe.Revit.DocumentData.Schedules.Collect;

internal static class ScheduleBindingResolver {
    private const string MissingParameter =
        "An element in this row does not have this parameter. Add it to the family or the project first.";

    public sealed record BindingColumn(
        int ValueIndex,
        int ColumnNumber,
        ScheduleField Field,
        string FieldName,
        MeasuredDisplayUnit? DisplayUnit
    );

    public static List<ScheduleCellBinding> ResolveRow(
        Document doc,
        IReadOnlyList<BindingColumn> columns,
        IReadOnlyList<string> values,
        IReadOnlyList<Element> boundElements,
        ScheduleParameterResolutionCache resolutionCache
    ) => columns
        .Select(column => ResolveCell(doc, column, values[column.ValueIndex], boundElements, resolutionCache))
        .ToList();

    private static ScheduleCellBinding ResolveCell(
        Document doc,
        BindingColumn column,
        string rendered,
        IReadOnlyList<Element> boundElements,
        ScheduleParameterResolutionCache resolutionCache
    ) {
        var blocker = ClassifyBlocker(column.Field);
        if (blocker != ScheduleCellBindingBlocker.None)
            return Blocked(column.ColumnNumber, blocker, blocker switch {
                ScheduleCellBindingBlocker.CalculatedField =>
                    "Revit calculates this column. Edit the parameters in its formula instead.",
                ScheduleCellBindingBlocker.CombinedParameterField =>
                    "This column joins several parameters. Edit each parameter on the element instead.",
                ScheduleCellBindingBlocker.RelatedElementField =>
                    $"The {column.Field.FieldType} field does not belong to the scheduled element.",
                ScheduleCellBindingBlocker.NonStandardDisplay =>
                    "This column shows a total, minimum or maximum. Edit the parameter on each element instead.",
                _ => MissingParameter
            });
        if (boundElements.Count == 0)
            return Blocked(column.ColumnNumber, ScheduleCellBindingBlocker.AmbiguousMembership,
                "This row does not uniquely identify its owners. Add a distinguishing column.");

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
            return Blocked(column.ColumnNumber, ScheduleCellBindingBlocker.ParameterNotFound, MissingParameter);

        var targets = resolved.Select(item => ParameterTargets.Read(item.Source, item.Parameter, column.FieldName))
            .Distinct().OrderBy(item => item.ElementId).ThenBy(item => item.ParameterId).ToList();
        var first = resolved[0].Parameter;
        var rawValues = targets.Select(item => item.RawValue).ToList();
        var scopes = targets.Select(target => target.Scope).Distinct().ToList();
        if (scopes.Count != 1 || scopes[0] is not ("type" or "instance"))
            return Blocked(column.ColumnNumber, ScheduleCellBindingBlocker.MixedScope,
                "The grouped elements do not share one parameter scope. Itemize the schedule to edit them.");
        var mixed = rawValues.Distinct(StringComparer.Ordinal).Count() > 1;
        var measured = !mixed && first.HasValue && first.StorageType == StorageType.Double && column.DisplayUnit?.TypeId != null;
        if (measured)
            targets = targets.Select(target => target with { DisplayValue = rendered, DisplayUnit = column.DisplayUnit }).ToList();
        var locked = targets.FirstOrDefault(item => item.IsReadOnly);
        return new ScheduleCellBinding(
            column.ColumnNumber,
            targets.Select(item => item.ElementId).Distinct().ToList(),
            ScheduleCollectorSupport.SafeGet(() => first.Definition?.Name) ?? column.FieldName,
            first.Id.Value(),
            ParameterTargets.StorageOf(first.StorageType),
            rawValues[0],
            measured ? rendered : ScheduleCollectorSupport.NullIfWhiteSpace(first.AsValueString())
                ?? ScheduleCollectorSupport.NullIfWhiteSpace(first.AsString()),
            scopes[0] == "type",
            locked == null,
            targets,
            locked != null ? ScheduleCellBindingBlocker.ReadOnlyParameter : ScheduleCellBindingBlocker.None,
            HasMixedValues: mixed,
            DisplayUnit: column.DisplayUnit,
            BlockerReason: locked?.ReadOnlyReason
        );
    }

    private static ScheduleCellBindingBlocker ClassifyBlocker(ScheduleField field) {
        if (field.IsCalculatedField)
            return ScheduleCellBindingBlocker.CalculatedField;
        if (field.IsCombinedParameterField)
            return ScheduleCellBindingBlocker.CombinedParameterField;
        if (!ScheduleCollectorSupport.IsSubjectField(field))
            return ScheduleCellBindingBlocker.RelatedElementField;
        if (field.DisplayType != ScheduleFieldDisplayType.Standard)
            return ScheduleCellBindingBlocker.NonStandardDisplay;
        if (!field.HasSchedulableField)
            return ScheduleCellBindingBlocker.ParameterNotFound;
        return ScheduleCellBindingBlocker.None;
    }

    private static ScheduleCellBinding Blocked(int columnNumber, ScheduleCellBindingBlocker blocker, string reason) =>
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
            blocker,
            BlockerReason: reason
        );
}
