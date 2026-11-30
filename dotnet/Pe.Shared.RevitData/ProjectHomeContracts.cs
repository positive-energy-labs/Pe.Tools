namespace Pe.Shared.RevitData;

/// <summary>The host-validated folder, relative to the shared root with forward slashes.</summary>
public sealed record ProjectHomeSetRequest(string Path);

/// <summary>The stored pointer read back from Project Information and whether it changed.</summary>
public sealed record ProjectHomeSetData(string Path, bool Changed);
