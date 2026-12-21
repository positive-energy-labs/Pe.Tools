namespace Pe.Revit.Extensions.FamParameter.Formula;

public static class FormulaDependencies {
    public static IEnumerable<FamilyParameter> GetDependencies(
        this FamilyParameter param,
        FamilyParameterSet parameters
    ) => parameters.GetReferencedIn(param.Formula);

    public static IEnumerable<FamilyParameter> GetDependents(
        this FamilyParameter param,
        FamilyParameterSet parameters
    ) {
        var all = parameters.OfType<FamilyParameter>().ToList();
        var siblings = all.Select(p => p.Definition.Name).ToList();
        return all
            .Where(p => !p.IsBuiltInParameter())
            .Where(p => param.IsReferencedIn(p.Formula, siblings));
    }
}