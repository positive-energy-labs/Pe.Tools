namespace Pe.Revit.Extensions.FamDocument;

public static class FamilyDocumentLabelDimensions {
    /// <summary>
    ///     Assign dimension labels without replacing any existing per-type value. Binding a label replaces the current type's
    ///     parameter value with the sketch distance, and in that same regeneration Revit writes the current type's WHOLE row
    ///     over the family's first-created type: text, numbers and Yes/No, not only the label (proven 2026-11-23 on fresh
    ///     and on saved, reopened families). So every settable cell is remembered and put back, not only the labels.
    ///     A reporting parameter is not settable (it reads its dimension), so it is left out.
    /// </summary>
    public static void LabelDimensions(this FamilyDocument document, IEnumerable<(Dimension Dimension, FamilyParameter Parameter)> labels) {
        var assignments = labels.ToList();
        if (assignments.Count == 0) return;
        var manager = document.FamilyManager;
        var parameters = assignments.Select(a => a.Parameter).Concat(manager.GetParameters().Where(p => !p.IsReadOnly))
            .GroupBy(p => p.Id).Select(group => group.First()).Where(p => p.Formula is null && !p.IsReporting).ToList();
        // ponytail: a blank text cell reads as "" so a leaked text can be cleared; a number with no value cannot be
        // un-set through the API and keeps what Revit wrote. Add a HasValue report here if such a cell ever matters.
        object? Read(FamilyType type, FamilyParameter parameter) =>
            document.GetValue(type, parameter) ?? (parameter.StorageType == StorageType.String ? "" : null);
        var values = manager.Types.Cast<FamilyType>().Select(type => (Type: type,
            Cells: parameters.Select(parameter => (Parameter: parameter, Value: Read(type, parameter))).Where(c => c.Value is not null).ToList())).ToList();
        var original = manager.CurrentType;
        try {
            var first = manager.Types.Cast<FamilyType>().OrderBy(type => type.Name, StringComparer.Ordinal).FirstOrDefault();
            if (first is not null && manager.CurrentType != first) manager.CurrentType = first;
            foreach (var (dimension, parameter) in assignments) dimension.FamilyLabel = parameter;
            document.Document.Regenerate();
            foreach (var (type, cells) in values) {
                var changed = cells.Where(cell => !Equals(Read(type, cell.Parameter), cell.Value)).ToList();
                if (changed.Count == 0) continue;
                if (manager.CurrentType != type) manager.CurrentType = type;
                foreach (var (parameter, value) in changed) {
                    switch (value) {
                    case double number: manager.Set(parameter, number); break;
                    case int integer: manager.Set(parameter, integer); break;
                    case string text: manager.Set(parameter, text); break;
                    case ElementId id: manager.Set(parameter, id); break;
                    default: throw new InvalidOperationException($"'{parameter.Definition.Name}' has a storage type that cannot be restored.");
                    }
                }
            }
        } finally { if (original is not null && manager.CurrentType != original) manager.CurrentType = original; }
    }
}
