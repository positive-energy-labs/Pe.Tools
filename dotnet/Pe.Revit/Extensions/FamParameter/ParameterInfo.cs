namespace Pe.Revit.Extensions.FamParameter;

public static class FamilyParameterParameterInfo {
    public static bool IsBuiltInParameter(this FamilyParameter param) {
        var builtInParam = (BuiltInParameter)param.Id.Value();
        return builtInParam != BuiltInParameter.INVALID && Enum.IsDefined(typeof(BuiltInParameter), builtInParam);
    }



    public static string Name(this FamilyParameter param) => param.Definition.Name;
}