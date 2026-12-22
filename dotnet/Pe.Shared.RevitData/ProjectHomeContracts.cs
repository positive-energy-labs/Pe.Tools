using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description("The stored pointer read from Project Information, or null when unbound.")]
public sealed record ProjectHomeGetData(string? Path);

[Description("The host-validated folder, relative to the shared root with forward slashes.")]
public sealed record ProjectHomeSetRequest(string Path);

[Description("The stored pointer read back from Project Information and whether it changed.")]
public sealed record ProjectHomeSetData(string Path, bool Changed);
