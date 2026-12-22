namespace Pe.Revit.Extensions.FamParameter.Formula;

public static class FormulaAnalysis {
    public static FamilyParameter? TryGetSingleReference(this FamilyParameterSet parameters, string formula) {
        if (string.IsNullOrWhiteSpace(formula)) return null;

        var referencedParams = parameters.GetReferencedIn(formula).ToList();
        if (referencedParams.Count != 1) return null;

        var param = referencedParams[0];
        return formula.Trim() == param.Definition.Name ? param : null;
    }
}