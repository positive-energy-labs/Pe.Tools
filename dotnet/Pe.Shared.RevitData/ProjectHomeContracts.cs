using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description("The stored pointer read from Project Information, or null when unbound.")]
public sealed record ProjectHomeGetData(string? Path);

[Description("The host-validated folder, relative to the shared root with forward slashes.")]
public sealed record ProjectHomeSetRequest(string Path);

[Description("The stored pointer read back from Project Information and whether it changed.")]
public sealed record ProjectHomeSetData(string Path, bool Changed);

[Description("The version 2 stamp on Project Information: the project home, this model's decision set, the central path stamped at binding, and for a copy the set it started from.")]
public sealed record ProjectStampData(string Path, string Set, string Central, string? From);
