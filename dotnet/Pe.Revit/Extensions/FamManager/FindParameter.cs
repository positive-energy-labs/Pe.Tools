namespace Pe.Revit.Extensions.FamManager;

public static class FamilyManagerFindParameter {
    public static FamilyParameter? FindParameter(this FamilyManager familyManager, ForgeTypeId parameter) {
        if (parameter == null) return null;
        return familyManager.GetParameter(parameter);
    }

    public static FamilyParameter? FindParameter(this FamilyManager familyManager, BuiltInParameter parameter) {
        if (parameter == BuiltInParameter.INVALID) return null;
        return familyManager.get_Parameter(parameter);
    }

    public static FamilyParameter? FindParameter(this FamilyManager familyManager, Definition definition) {
        if (definition == null) return null;
        return familyManager.get_Parameter(definition);
    }

    public static FamilyParameter? FindParameter(this FamilyManager familyManager, Guid guid) {
        if (guid == Guid.Empty) return null;
        return familyManager.get_Parameter(guid);
    }

    public static FamilyParameter? FindParameter(this FamilyManager familyManager, string name) {
        try {
            return familyManager.get_Parameter(name);
        } catch (NullReferenceException ex) {
            throw new Exception($"Failed parameter {name} lookup likely because it was deleted and the document has not regenerated", ex);
        }
    }
}