using System.Text.RegularExpressions;

namespace Pe.Revit.Extensions.FamParameter.Formula;

internal static class FormulaUtils {
    public static readonly HashSet<string> RevitFunctions = new(StringComparer.OrdinalIgnoreCase) {
        "sin",
        "cos",
        "tan",
        "asin",
        "acos",
        "atan",
        "exp",
        "log",
        "sqrt",
        "abs",
        "if",
        "or",
        "and",
        "not",
        "text_file_lookup_obsoleted",
        "pi",
        "ConduitSize_Lookup_obsoleted",
        "round",
        "roundup",
        "rounddown",
        "size_lookup",
        "ln"
    };


    public static readonly char[] BoundaryChars = [
        '+', '-', '*', '/', '^', '=', '>', '<', ' ', '[', ']', '(', ')', ',', '\t', '\r', '\n'
    ];

    internal static IEnumerable<string> ExtractInvalidTokens(string formula, IEnumerable<string> validParameterNames) {
        if (string.IsNullOrWhiteSpace(formula))
            return [];

        var tokens = ExtractUnknownTokens(formula, validParameterNames);

        return tokens.Where(CouldBeParameterReference).Distinct();
    }

    internal static IEnumerable<string>
        ExtractSuspiciousTokens(string formula, IEnumerable<string> validParameterNames) {
        if (string.IsNullOrWhiteSpace(formula))
            return [];

        var tokens = ExtractUnknownTokens(formula, validParameterNames);

        return tokens
            .Where(t => !string.IsNullOrEmpty(t) && char.IsDigit(t[0]))
            .Where(t => !double.TryParse(t, out _))
            .Distinct();
    }

    private static IEnumerable<string> ExtractUnknownTokens(string formula, IEnumerable<string> validParameterNames) {
        var maskedFormula = new string(MaskKnownNames(formula, validParameterNames, out _));
        return maskedFormula.Split(BoundaryChars, StringSplitOptions.RemoveEmptyEntries);
    }

    internal static HashSet<string> ExtractReferencedNames(string formula, IEnumerable<string> candidateNames) {
        if (string.IsNullOrEmpty(formula)) return [];
        MaskKnownNames(formula, candidateNames, out var referenced);
        return referenced;
    }

    private static char[] MaskKnownNames(string formula, IEnumerable<string> candidateNames, out HashSet<string> masked) {
        var withoutStrings = Regex.Replace(formula, "\"[^\"]*\"", " ");

        var sortedParams = candidateNames
            .Where(p => !string.IsNullOrEmpty(p))
            .Distinct(StringComparer.Ordinal)
            .OrderByDescending(p => p.Length)
            .ToList();

        var chars = withoutStrings.ToCharArray();

        masked = new HashSet<string>(StringComparer.Ordinal);
        foreach (var paramName in sortedParams)
            if (MaskParameter(chars, paramName)) masked.Add(paramName);
        return chars;
    }

    private static bool CouldBeParameterReference(string token) {
        if (string.IsNullOrEmpty(token)) return false;

        if (char.IsDigit(token[0])) return false;

        if (RevitFunctions.Contains(token)) return false;

        return true;
    }

    internal static bool LooksLikeUnitSuffix(string token) {
        if (string.IsNullOrEmpty(token)) return false;

        if (token.Length > 5) return false;

        if (token.Contains('_')) return false;

        if (token.Any(c => c >= '0' && c <= '9')) return false;

        if (!token.Any(char.IsLetter)) return false;

        return true;
    }

    private static bool MaskParameter(char[] chars, string paramName) {
        var maskedAny = false;
        var paramLen = paramName.Length;
        var maxStart = chars.Length - paramLen;

        for (var i = 0; i <= maxStart; i++) {
            if (chars[i] != paramName[0])
                continue;

            var matches = true;
            for (var j = 1; j < paramLen; j++) {
                if (chars[i + j] != paramName[j]) {
                    matches = false;
                    break;
                }
            }

            if (!matches)
                continue;

            var leftValid = i == 0 || BoundaryChars.Contains(chars[i - 1]);
            var rightValid = i + paramLen >= chars.Length || BoundaryChars.Contains(chars[i + paramLen]);

            if (leftValid && rightValid) {
                for (var j = 0; j < paramLen; j++) chars[i + j] = ' ';
                maskedAny = true;
                i += paramLen - 1;
            }
        }

        return maskedAny;
    }
}