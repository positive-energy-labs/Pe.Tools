namespace Pe.Shared.Product;

public sealed record ProductUserContentLayout(string RootPath, ScriptingWorkspaceLayout Scripting) {
    public static ProductUserContentLayout ForCurrentUser(string? productHomePath = null) {
        var rootPath = ProductPathing.UserRoot(productHomePath);
        return new ProductUserContentLayout(
            rootPath, new ScriptingWorkspaceLayout(Path.Combine(rootPath, ProductPathNames.PodsDirectoryName)));
    }
}
