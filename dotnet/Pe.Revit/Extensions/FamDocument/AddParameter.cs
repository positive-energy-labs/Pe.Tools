using Pe.Revit.Extensions.FamManager;

namespace Pe.Revit.Extensions.FamDocument;

public static class FamilyDocumentAddParameter {
    public static FamilyParameter AddFamilyParameter(
        this FamilyDocument famDoc,
        string name,
        ForgeTypeId? propertiesGroup = null,
        ForgeTypeId? dataType = null,
        bool isInstance = true
    ) {
        if (dataType == null) dataType = SpecTypeId.String.Text;
        if (propertiesGroup == null) propertiesGroup = new ForgeTypeId("");

        var fm = famDoc.FamilyManager;

        var parameter = fm.FindParameter(name);
        parameter ??= fm.AddParameter(name, propertiesGroup, dataType, isInstance);
        return parameter;
    }
    public static FamilyParameter AddSharedParameter(
        this FamilyDocument famDoc,
        SharedParameterDefinition sharedParam
    ) {
        var sharedParamElement = famDoc.FamilyManager.FindParameter(sharedParam.ExternalDefinition.GUID);
        if (sharedParamElement != null) return sharedParamElement;

        return famDoc.FamilyManager.AddParameter(sharedParam.ExternalDefinition, sharedParam.GroupTypeId,
            sharedParam.IsInstance);
    }
}
