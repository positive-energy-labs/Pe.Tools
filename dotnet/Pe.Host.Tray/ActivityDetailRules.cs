using System.Text.RegularExpressions;

namespace Pe.Host.Tray;

internal enum DetailRead { Value, Name }

internal enum DetailKind { Text, Address }

internal sealed record DetailRow(
    string[] Apps, string Field, DetailKind Kind, DetailRead Read,
    string? ClassName = null, string? AutomationId = null);

internal static class ActivityDetailRules {
    internal const int MaxValue = 512;

    internal static readonly DetailRow[] Table = [
        new(["chrome", "msedge", "brave"], "address", DetailKind.Address, DetailRead.Value, ClassName: "OmniboxViewViews"),
    ];

    private static readonly Regex PlainAnchor = new(@"^#[\w\-/.]*$", RegexOptions.ECMAScript);

    internal static DetailRow[] For(string app) =>
        Table.Where(row => row.Apps.Contains(app, StringComparer.OrdinalIgnoreCase)).ToArray();

    internal static string? Clean(DetailKind kind, string? raw) {
        var text = (raw ?? "").Trim();
        if (kind == DetailKind.Address) {
            if (text.Any(char.IsWhiteSpace) || !(text.Contains('.') || text.Contains(':'))) return null;
            var hash = text.IndexOf('#');
            var anchor = hash < 0 ? "" : text[hash..];
            if (hash >= 0) text = text[..hash];
            var query = text.IndexOf('?');
            if (query >= 0) text = text[..query];
            if (text.Length > 0 && PlainAnchor.IsMatch(anchor)) text += anchor;
        }
        return text.Length == 0 ? null : text[..Math.Min(text.Length, MaxValue)];
    }

    internal static string CaptureApp(string key, bool packaged) {
        var name = packaged ? key : key[(key.LastIndexOf('#') + 1)..];
        if (!packaged && name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) name = name[..^4];
        return name[..Math.Min(name.Length, 128)];
    }
}
