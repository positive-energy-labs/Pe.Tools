namespace Pe.Shared.RevitData.Families;

public static class FamilyModelPrune {
    public static List<FamilyModelUnmodeledFact> RefLinesWithoutTwoPlanes(FamilyModel model) {
        var facts = new List<FamilyModelUnmodeledFact>();
        var dropped = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (name, line) in model.RefLines.Where(entry => entry.Value.From.Count != 2).ToList()) {
            facts.Add(Fact($"$.refLines.{name}.from", ("on", line.On), ("planes", string.Join(", ", line.From))));
            _ = model.RefLines.Remove(name);
            _ = dropped.Add(name);
        }
        if (dropped.Count == 0) return facts;
        foreach (var (slug, dim) in model.Dimensions.Where(entry => entry.Value.Between.Any(dropped.Contains)).ToList()) {
            facts.Add(Fact($"$.dimensions.{slug}.between", ("references", string.Join(", ", dim.Between))));
            _ = model.Dimensions.Remove(slug);
        }
        foreach (var (slug, nested) in model.Nested.Where(entry => entry.Value.Host.StartsWith("line:", StringComparison.Ordinal) &&
                     dropped.Contains(entry.Value.Host[5..].Split('.')[0])).ToList()) {
            facts.Add(Fact($"$.nested.{slug}.host", ("host", nested.Host)));
            _ = model.Nested.Remove(slug);
        }
        return facts;
    }

    private static FamilyModelUnmodeledFact Fact(string path, params (string Key, string Value)[] facts) => new() {
        Reason = UnmodeledReason.RefLineStartNotTwoPlanes,
        Path = path,
        Facts = facts.ToDictionary(f => f.Key, f => f.Value, StringComparer.Ordinal)
    };
}
