namespace Pe.App;

internal static class GenerationAssemblies {
    internal static bool IsCollectible(string name) =>
        name.StartsWith("Pe.", StringComparison.OrdinalIgnoreCase)
        && !name.StartsWith("Pe.Shared.", StringComparison.OrdinalIgnoreCase)
        && (!name.StartsWith("Pe.App", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Pe.App.Generation", StringComparison.OrdinalIgnoreCase));
}
