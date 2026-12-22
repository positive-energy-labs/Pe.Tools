namespace Pe.Revit.Extensions.Id;

public static class LabelExtensions {
    public static string ToReadableLabel(this ForgeTypeId typeId) {
        {
            if (typeId.Empty()) return string.Empty;

            if (ParameterUtils.IsBuiltInParameter(typeId)) return LabelUtils.GetLabelForBuiltInParameter(typeId);
            if (ParameterUtils.IsBuiltInGroup(typeId)) return LabelUtils.GetLabelForGroup(typeId);
            if (typeId.TypeId == "autodesk.parameter:group-1.0.0") return LabelUtils.GetLabelForGroup(new ForgeTypeId());
            if (UnitUtils.IsUnit(typeId)) return LabelUtils.GetLabelForUnit(typeId);
            if (UnitUtils.IsSymbol(typeId)) return LabelUtils.GetLabelForSymbol(typeId);
            if (SpecUtils.IsSpec(typeId)) return LabelUtils.GetLabelForSpec(typeId);
            if (Category.IsBuiltInCategory(typeId)) return LabelUtils.GetLabelFor(Category.GetBuiltInCategory(typeId));
            try { return LabelUtils.GetLabelForDiscipline(typeId); }
            catch (Autodesk.Revit.Exceptions.ArgumentException) { return typeId.TypeId; }
        }

    }
}
