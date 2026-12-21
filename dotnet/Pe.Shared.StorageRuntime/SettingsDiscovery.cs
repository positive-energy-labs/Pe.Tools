namespace Pe.Shared.StorageRuntime;

public enum SettingsFileKind {
    Profile,
    Fragment,
    Schema,
    Other
}

public record SettingsDiscoveryOptions(
    string? SubDirectory = null,
    bool Recursive = false,
    bool IncludeFragments = true,
    bool IncludeSchemas = true
);

public record SettingsFileEntry(
    string Path,
    string RelativePath,
    string RelativePathWithoutExtension,
    string Name,
    string BaseName,
    string? Directory,
    DateTimeOffset ModifiedUtc,
    SettingsFileKind Kind,
    bool IsFragment,
    bool IsSchema
);

public record SettingsFileNode(
    string Name,
    string RelativePath,
    string RelativePathWithoutExtension,
    string Id,
    DateTimeOffset ModifiedUtc,
    SettingsFileKind Kind,
    bool IsFragment,
    bool IsSchema
);

public record SettingsDirectoryNode(
    string Name,
    string RelativePath,
    List<SettingsDirectoryNode> Directories,
    List<SettingsFileNode> Files
);

public record SettingsDiscoveryResult(
    List<SettingsFileEntry> Files,
    SettingsDirectoryNode Root
);