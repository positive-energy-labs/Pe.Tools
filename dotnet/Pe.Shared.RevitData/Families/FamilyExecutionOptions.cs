using System.ComponentModel;
namespace Pe.Shared.RevitData.Families;

[Description("Serializable execution behavior authored beside a Family Foundry profile.")]
public sealed class ExecutionOptions {
    [Description("Bundle lowered native operations into one edit transaction inside the whole-family rollback group.")]
    public bool SingleTransaction { get; init; } = true;

    [Description("Batch consecutive type operations.")]
    public bool OptimizeTypeOperations { get; init; } = true;

    [Description("Enable an optional processor snapshot pipeline when the caller supplies one.")]
    public bool EnableCollectors { get; init; } = true;

    [Description("Suppress non-fatal Revit warnings while retaining commit diagnostics.")]
    public bool SuppressWarnings { get; init; }

    [Description(
        "Capture the parameter dependency graph per family before the operations run and emit it as a diagnostic (up to ~1 s on a large family). " +
        "Off by default.")]
    public bool CaptureDependencyGraph { get; init; }
}
