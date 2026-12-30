using System.Diagnostics;
using System.Text.RegularExpressions;

namespace Pe.Shared.Product;

/// <summary>Where a Revit started by tooling keeps its data: in the home its present caller lent it, else in the session's own folder. Never in Documents or on the firm drive. Debug builds only.</summary>
public static class SessionHome {
    public const string FileName = "product-home.json";

    public static LentHome Read(string folder) {
        var own = new LentHome(Path.Combine(folder, "home"),
            Path.Combine(folder, "shared", "Software", ProductIdentity.ProductName), null);
        try {
            using var file = new FileStream(Path.Combine(folder, FileName), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(file);
            var text = reader.ReadToEnd();
            string Field(string name) => Regex.Unescape(Regex.Match(text, $@"""{name}""\s*:\s*""((?:[^""\\]|\\.)*)""").Groups[1].Value);
            var lent = new LentHome(Field("productHome"), Field("sharedRoot"), Field("sourceRoot"));
            var owner = Regex.Match(text, @"""ownerPid""\s*:\s*(\d+)").Groups[1].Value;
            using var process = Process.GetProcessById(int.Parse(owner));
            return !process.HasExited && new[] { lent.User, lent.Shared, lent.SourceRoot }.All(Path.IsPathRooted)
                && Directory.Exists(lent.User) ? lent : own;
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException
                                            or FormatException or InvalidOperationException) {
            return own;
        }
    }
}

public sealed partial record LentHome {
    private static string? _sessionFolder;

    static partial void Enter(string? sessionFolder) => _sessionFolder = sessionFolder;
    static partial void Find(ref LentHome? home) => home = _sessionFolder is null ? null : SessionHome.Read(_sessionFolder);
}
