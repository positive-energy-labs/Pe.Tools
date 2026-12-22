namespace Pe.Revit.Extensions.FamParameter.Formula;

public static class FormulaReferences {
    public static bool IsReferencedIn(this FamilyParameter param, string formula, IEnumerable<string>? siblingNames = null) {
        var parameterName = param.Definition.Name;
        if (string.IsNullOrEmpty(parameterName) || string.IsNullOrEmpty(formula)) return false;

        IEnumerable<string> candidates = siblingNames is null ? [parameterName] : siblingNames.Append(parameterName);
        return GetReferencedNames(candidates, formula).Contains(parameterName);
    }

    public static HashSet<string> GetReferencedNames(this IEnumerable<string> candidateNames, string formula) =>
        FormulaUtils.ExtractReferencedNames(formula, candidateNames);

    public static IEnumerable<FamilyParameter> GetReferencedIn(
        this FamilyParameterSet parameters,
        string formula
    ) {
        if (string.IsNullOrWhiteSpace(formula))
            return [];

        var all = parameters.OfType<FamilyParameter>().ToList();
        var referenced = all.Select(p => p.Definition.Name).GetReferencedNames(formula);
        return all.Where(p => referenced.Contains(p.Definition.Name));
    }

    public static IEnumerable<string> GetInvalidReferences(
        this FamilyParameterSet parameters,
        string formula
    ) {
        if (string.IsNullOrWhiteSpace(formula))
            return [];

        var validParamNames = parameters
            .OfType<FamilyParameter>()
            .Select(p => p.Definition.Name);

        return FormulaUtils.ExtractInvalidTokens(formula, validParamNames);
    }

    public static IEnumerable<string> GetSuspiciousTokens(
        this FamilyParameterSet parameters,
        string formula
    ) {
        if (string.IsNullOrWhiteSpace(formula))
            return [];

        var validParamNames = parameters
            .OfType<FamilyParameter>()
            .Select(p => p.Definition.Name);

        return FormulaUtils.ExtractSuspiciousTokens(formula, validParamNames);
    }
}