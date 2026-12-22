using Pe.Shared.Product;

namespace Pe.Shared.StorageRuntime;

public sealed class ModuleStorage(string module) {
    public string ModuleKey { get; } = string.IsNullOrWhiteSpace(module)
        ? throw new ArgumentException("Module is required.", nameof(module))
        : module;

    public StateStorage State() => StateStorage.ExactDir(
        ProductRuntimeLayout.Current.State.ResolveModuleStatePath(this.ModuleKey)
    );

    public OutputStorage Output() => new(
        ProductRuntimeLayout.Current.State.ModuleOutputPath,
        this.ModuleKey
    );
}
