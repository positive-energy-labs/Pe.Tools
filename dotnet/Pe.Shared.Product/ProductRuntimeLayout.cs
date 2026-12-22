namespace Pe.Shared.Product;

public enum ProductLane { Dev, Installed }

public sealed record ProductRuntimeLayout(ProductLane Lane, string OwnerRoot, string RootPath) {
    private static ProductRuntimeLayout? _current;

    public static ProductRuntimeLayout Current => _current ?? throw new InvalidOperationException(
        "The shell did not configure the product runtime. Pe.App (also in Revit test runs, where the SDK boots it), Pe.Host.Tray and Pe.Rhvac.Tool call ProductRuntimeLayout.Configure once at startup.");

    internal static ProductRuntimeLayout? Configured => _current;

    public static ProductRuntimeLayout Configure(ProductLane lane, string ownerRoot) {
        var layout = For(lane, ownerRoot, Environment.GetEnvironmentVariable(ProductPathNames.ProductHomeVariable));
        if (Interlocked.CompareExchange(ref _current, layout, null) is not null)
            throw new InvalidOperationException("The product runtime is already configured for this process.");
        return layout;
    }

    public static ProductRuntimeLayout For(ProductLane lane, string ownerRoot, string? productHome) {
        var root = ProductPathing.StateRoot(lane, ownerRoot, productHome,
            Environment.GetEnvironmentVariable(ProductPathNames.SharedRootVariable), ProductPathing.DocumentsUserRoot);
        if (lane == ProductLane.Dev && (Path.GetFullPath(root) + Path.DirectorySeparatorChar).StartsWith(
                Path.GetFullPath(ProductPathing.InstalledNamespace) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"Dev runtime cannot use installed product state '{root}'.");
        return new ProductRuntimeLayout(lane, ownerRoot, root);
    }

    public static (ProductLane Lane, string Root, string[] Launch) ParseOwnerArguments(string[] args) {
        if (args.Length < 4 || args[0] != "--lane" || args[2] != "--root" || !IsFullyQualified(args[3]))
            throw new ArgumentException("Expected --lane <dev|installed> --root <absolute owner root> before the launch arguments.");
        var lane = args[1] switch {
            "dev" => ProductLane.Dev,
            "installed" => ProductLane.Installed,
            _ => throw new ArgumentException($"Unknown lane '{args[1]}'.")
        };
        return (lane, args[3], args.Skip(4).ToArray());
    }

    private static bool IsFullyQualified(string path) =>
        path.Length >= 3 && char.IsLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/')
        || path.StartsWith(@"\\", StringComparison.Ordinal);

    public string LaneName => this.Lane == ProductLane.Dev ? "dev" : "installed";
    public string? SourceRoot => this.Lane == ProductLane.Dev ? this.OwnerRoot : null;
    public string? InstallRoot => this.Lane == ProductLane.Installed ? this.OwnerRoot : null;
    public string ScratchPath => Path.Combine(this.RootPath, "scratch");
    public ProductRuntimeStateLayout State => new(Path.Combine(this.RootPath, ProductPathNames.StateDirectoryName));
    public ProductRuntimeLogLayout Logs => new(Path.Combine(this.RootPath, ProductPathNames.LogsDirectoryName));
    public ProductRuntimeCacheLayout Cache => new(Path.Combine(this.RootPath, ProductPathNames.CacheDirectoryName));
}

public sealed record ProductRuntimeStateLayout(string RootPath) {
    public string WorkPath => Path.Combine(this.RootPath, "Work");
    public string T3Path => Path.Combine(this.RootPath, "T3");
    public string AgentPath => Path.Combine(this.RootPath, "Agent");
    public string AgentInstructionsPath => Path.Combine(this.AgentPath, ProductPathNames.AgentInstructionsFileName);
    public string HomesConfigPath => Path.Combine(this.RootPath, ProductPathNames.HomesConfigFileName);
    public string RunsPath => Path.Combine(this.RootPath, "Runs");
    public string PodlessRunsPath => Path.Combine(this.RunsPath, ProductPathNames.PodlessRunsDirectoryName);
    public string ModuleOutputPath => Path.Combine(this.RunsPath, ProductPathNames.ModuleOutputDirectoryName);

    public string PageStatePath(string pageSlug) => Path.Combine(this.RootPath, "Pages", Segment(pageSlug, nameof(pageSlug)));

    public string RunPath(string? podId, string runId) => Path.Combine(
        podId is null ? this.PodlessRunsPath : Path.Combine(this.RunsPath, PodSegment(podId)), Segment(runId, nameof(runId)));

    public string BlobPath(string sha256) => Path.Combine(this.RootPath, "Blobs", "sha256", Segment(sha256, nameof(sha256)));

    private static string PodSegment(string podId) => podId.StartsWith("_", StringComparison.Ordinal)
        ? throw new ArgumentException($"Pod id '{podId}' cannot start with an underscore; that prefix is reserved under Runs.", nameof(podId))
        : Segment(podId, nameof(podId));

    private static string Segment(string value, string paramName) =>
        string.IsNullOrWhiteSpace(value) || value is "." or ".." || value.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
        || value != value.Trim() || value.EndsWith(".", StringComparison.Ordinal)
            ? throw new ArgumentException($"'{value}' is not one folder name.", paramName)
            : value;

    public string GlobalStatePath => Path.Combine(this.RootPath, ProductPathNames.GlobalDirectoryName);
    public string ApsAuthStatePath => Path.Combine(this.RootPath, "aps-auth");
    public string ApsTokenStorePath => Path.Combine(this.ApsAuthStatePath, "tokens.json");
    public string ApsCredentialsPath => Path.Combine(this.ApsAuthStatePath, "credentials.json");

    public string ResolveModuleStatePath(string module) =>
        ProductPathing.ResolveSafeSubDirectoryPath(this.RootPath, module, nameof(module));
}

public sealed record ProductRuntimeLogLayout(string RootPath) {
    public string HostLogPath => Path.Combine(this.RootPath, ProductPathNames.HostLogFileName);
    public string RevitAppLogPath => Path.Combine(this.RootPath, ProductPathNames.RevitAppLogFileName);
}

public sealed record ProductRuntimeCacheLayout(string RootPath) {
    public string ResolveModuleCachePath(string module) =>
        ProductPathing.ResolveSafeSubDirectoryPath(this.RootPath, module, nameof(module));
}
