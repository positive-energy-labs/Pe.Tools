using Pe.App.Host;
using Pe.Revit.Ui.Core;
using Serilog;
using System.Windows;
using System.Windows.Media;

namespace Pe.App.Commands.Palette.CommandPalette;

internal sealed class CapabilityPaletteItem(
    CapabilityCatalogRow row, CapabilityTarget target, CancellationToken ct) : IPaletteListItem {
    private static readonly SemaphoreSlim IconDownloads = new(6);
    private ImageSource? _icon;

    internal CapabilityCatalogRow Row { get; } = row;
    internal string Key => this.Row.Key;
    internal string Kind => this.Row.Kind;
    internal CancellationToken Scope => ct;
    internal string? Refusal =>
        !this.Row.Principal.Contains("human") ? "Unavailable to this caller."
        // Revit checks postability on the live act. Discovery only sampled it in an earlier API callback.
        : this.Kind != "revit" && this.Row.Availability?.State == "unavailable"
            ? this.Row.Availability.Reason ?? "Unavailable in this Revit session."
        : target.DocumentKey is null && this.Row.Needs is "document" or "project-document" or "family-document"
            ? "Open a Revit document to run this action."
            : null;

    internal bool Matches(CapabilityCatalogRow other) =>
        (this.Row with {
            Availability = this.Kind == "revit" ? other.Availability : this.Row.Availability,
            Principal = other.Principal,
            Finds = other.Finds
        }) == other &&
        this.Row.Principal.SequenceEqual(other.Principal) &&
        (this.Row.Finds ?? []).SequenceEqual(other.Finds ?? []);

    public string TextPrimary => this.Row.Title;
    public string TextSecondary => this.Refusal is { } reason ? $"{reason}  {this.Row.Description}" : this.Row.Description;
    public string? TextPill => this.Kind switch {
        "op" => "Operation",
        "page" => "Page",
        "tool" => "Tool",
        "revit" => "Revit",
        _ => this.Row.Package?.Id
    };
    public Func<string> GetTextInfo => () => string.Join("\n",
        new[] { this.TextSecondary, this.Key }.Concat(this.Row.Finds ?? []));
    public System.Windows.Media.Color? ItemColor => null;
    public ImageSource Icon => this._icon ??= this.CreateIcon();

    private ImageSource CreateIcon() {
        var fallback = this.Kind switch {
            "op" => "Zap", "script" => "FileCode", "page" => "PanelTop", "revit" => "Command", _ => "Wrench"
        };
        var geometry = Geometry.Parse((this.Row.Icon.Glyph ?? fallback) switch {
            "Zap" => "M13 2 L3 14 H11 L11 22 L21 10 H13 Z",
            "FileCode" => "M5 2 H14 L19 7 V22 H5 Z M10 10 L7 13 L10 16 M14 10 L17 13 L14 16",
            "PanelTop" => "M3 4 H21 V20 H3 Z M3 9 H21",
            "Command" => "M9 7 V17 A2 2 0 1 1 7 15 H17 A2 2 0 1 1 15 17 V7 A2 2 0 1 1 17 9 H7 A2 2 0 1 1 9 7 Z",
            "Wind" => "M2 8 H15 A3 3 0 1 0 12 5 M2 12 H19 A3 3 0 1 1 16 15 M2 16 H9 A3 3 0 1 1 6 19",
            "Table2" => "M3 4 H21 V20 H3 Z M3 10 H21 M3 15 H21 M9 4 V20",
            "House" => "M2 11 L12 3 L22 11 M5 9 V21 H19 V9 M10 21 V15 H14 V21",
            "Server" => "M3 4 H21 V10 H3 Z M3 14 H21 V20 H3 Z M6 7 H8 M6 17 H8",
            "Terminal" => "M3 4 H21 V20 H3 Z M6 8 L10 12 L6 16 M12 16 H17",
            "Settings2" => "M3 7 H10 M14 7 H21 M3 17 H15 M19 17 H21 M10 4 V10 H14 V4 Z M15 14 V20 H19 V14 Z",
            "LayoutGrid" => "M3 3 H10 V10 H3 Z M14 3 H21 V10 H14 Z M3 14 H10 V21 H3 Z M14 14 H21 V21 H14 Z",
            "Map" => "M3 6 L9 3 L15 6 L21 3 V18 L15 21 L9 18 L3 21 Z M9 3 V18 M15 6 V21",
            "GitBranch" => "M6 7 V17 M8 15 C15 15 18 13 18 8 M4 5 A2 2 0 1 0 8 5 A2 2 0 1 0 4 5 M4 19 A2 2 0 1 0 8 19 A2 2 0 1 0 4 19 M16 6 A2 2 0 1 0 20 6 A2 2 0 1 0 16 6",
            "Link2" => "M9 7 H7 A5 5 0 0 0 7 17 H9 M15 7 H17 A5 5 0 0 1 17 17 H15 M8 12 H16",
            "MessageSquare" => "M3 4 H21 V17 H9 L3 21 Z",
            _ => this.Kind switch {
                "page" => "M3 4 H21 V20 H3 Z M3 9 H21",
                "script" => "M5 2 H14 L19 7 V22 H5 Z M9 11 L12 14 L9 17 M13 17 H16",
                _ => "M14 6 L18 2 L21 5 L17 9 V13 L14 16 L11 15 L5 21 L2 18 L8 12 L7 9 L10 6 Z"
            }
        });
        var drawing = new DrawingGroup {
            Children = {
                new GeometryDrawing(Brushes.Transparent, null, new RectangleGeometry(new Rect(0, 0, 24, 24))),
                new GeometryDrawing(null, new Pen(Brushes.SlateGray, 1.7), geometry)
            }
        };
        // The list realizes icons only for visible rows. Keep one image object while its pixels arrive.
        if (this.Row.Icon.Image is not null) _ = this.LoadIconAsync(drawing);
        return new DrawingImage(drawing);
    }

    private async Task LoadIconAsync(DrawingGroup drawing) {
        try {
            await IconDownloads.WaitAsync(ct);
            try {
                var asset = await CapabilityCatalogClient.ReadIconAsync(this.Row, target, ct);
                if (asset is not { } icon || ct.IsCancellationRequested) return;
                var image = CapabilityIconDecoder.Decode(icon.Bytes, icon.IsSvg);
                drawing.Children[1] = new ImageDrawing(image, new Rect(0, 0, 24, 24));
            } finally {
                IconDownloads.Release();
            }
        } catch (OperationCanceledException) when (ct.IsCancellationRequested) {
        } catch (Exception ex) {
            Log.Debug(ex, "Could not draw the catalog icon for {CapabilityKey}", this.Key);
        }
    }
}
