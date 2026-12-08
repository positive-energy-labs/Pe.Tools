using Autodesk.Windows;
using Pe.Revit.Global.Lib;
using Pe.Shared.RevitData;
using System.Collections;
using System.ComponentModel;
using System.IO;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using RibbonItem = Autodesk.Windows.RibbonItem;

namespace Pe.Revit.Global.Ui;

public class Ribbon {
    /// <summary>
    ///     Container types that can have child ribbon items.
    ///     Static to avoid allocation on every HasItemsCollection call.
    /// </summary>
    private static readonly HashSet<string> ContainerTypes = [
        "RibbonFoldPanel",
        "RibbonRowPanel",
        "RibbonSplitButton",
        "RibbonChecklistButton",
        "RvtMenuSplitButton",
        "SplitRadioGroup",
        "DesignOptionCombo",
        "RibbonMenuItem",
        "SwitchWindowMenuButton" // Dynamic menu showing open views 
    ];

    public static IEnumerable<DiscoveredTab> GetAllTabs() =>
        ComponentManager.Ribbon.Tabs
            .Where(tab => tab.IsVisible && tab.IsEnabled)
            .Select(tab => new DiscoveredTab {
                Id = tab.Id,
                Name = tab.Title,
                Panels = tab.Panels,
                DockedPanels = tab.DockedPanelsView,
                RibbonControl = tab.RibbonControl
            })
            .ToList();

    public static IEnumerable<DiscoveredPanel> GetAllPanels() => GetAllPanels(includeDisabled: false);

    private static IEnumerable<DiscoveredPanel> GetAllPanels(bool includeDisabled) =>
        ComponentManager.Ribbon.Tabs
            .Where(tab => tab.IsVisible && (includeDisabled || tab.IsEnabled))
            .SelectMany(tab => tab.Panels
                .Where(panel => panel.IsVisible && (includeDisabled || panel.IsEnabled))
                .Select(panel => new DiscoveredPanel {
                    Tab = tab, Cookie = panel.Cookie, Source = panel.Source, RibbonControl = panel.RibbonControl,
                    Enabled = tab.IsEnabled && panel.IsEnabled
                }))
            .ToList();

    /// <summary>
    ///     Retrieves all commands from the ribbon with specialized handling for each item type.
    /// </summary>
    public static IEnumerable<DiscoveredCommand> GetAllCommands() => GetAllCommands(includeDisabled: false);

    internal static RibbonCommandListData ListCommands(UIApplication uiApp, int maxRows) {
        var commands = GetAllCommands(includeDisabled: true)
            .Where(command => Commands.TryGetBuiltinRibbonCommand(command.Id, out var held) && !held)
            .ToArray();
        var shortcuts = ShortcutsService.Instance;
        var shortcutMetadata = shortcuts.GetAllShortcuts();
        var iconBudget = 2 * 1024 * 1024; // Bound base64 characters across the bridge response.
        var rows = new List<RibbonCommandRow>();

        foreach (var command in commands.Take(maxRows)) {
            shortcutMetadata.TryGetValue(command.Id, out var info);
            var path = info is { Paths.Count: > 0 }
                ? string.Join("; ", info.Paths)
                : $"{command.Tab} > {command.Panel.Split('_').Last()}";
            var title = string.IsNullOrWhiteSpace(command.Text) ? info?.CommandName ?? command.Name : command.Text;
            if (string.IsNullOrWhiteSpace(title)) title = command.Id;
            var icon = iconBudget > 0 ? EncodeIcon(command.Image) : null;
            if (icon is not null) {
                if (icon.Length <= iconBudget) iconBudget -= icon.Length;
                else icon = null;
            }
            rows.Add(new RibbonCommandRow(command.Id, title, path,
                shortcuts.GetLiveShortcuts(command.Id).FirstOrDefault(),
                command.Enabled && Commands.IsAvailable(uiApp, command.Id), icon));
        }

        return new RibbonCommandListData(rows,
            new RevitDataResultPage(commands.Length, rows.Count, rows.Count < commands.Length));
    }

    internal delegate bool TryLookupBuiltinCommand(string id, out bool held);

    internal static Result<RevitCommandId> ResolvePostableCommand(UIApplication uiApp, string id) =>
        ResolvePostableCommand(
            id,
            Commands.TryGetBuiltinRibbonCommand,
            commandId => ((CommandRef)commandId).GetPostableCommandId(uiApp));

    internal static Result<TCommandId> ResolvePostableCommand<TCommandId>(
        string id,
        TryLookupBuiltinCommand tryGetBuiltin,
        Func<string, Result<TCommandId>> resolveCommandId) {
        if (string.IsNullOrWhiteSpace(id) || !tryGetBuiltin(id, out var held))
            return new InvalidOperationException("Only supported built-in ribbon commands can be posted.");
        if (held)
            return new InvalidOperationException("This command is held for the person to run in Revit.");

        return resolveCommandId(id);
    }

    private static IEnumerable? GetContainerChildren(RibbonItem item, string itemType) =>
        ContainerTypes.Contains(itemType) ? item switch {
            RibbonRowPanel row => row.Items,
            RibbonListButton button => button.Items,
            RibbonList list => list.Items,
            RibbonMenuItem menu => menu.Items,
            _ => null
        } : null;

    private static IEnumerable<DiscoveredCommand> GetAllCommands(bool includeDisabled, bool includeImages = true) {
        var commandList = new List<DiscoveredCommand>();

        foreach (var panel in GetAllPanels(includeDisabled)) {
            var items = panel.Source?.Items;
            if (items == null)
                continue;

            foreach (var item in items)
                ProcessRibbonItem(item, panel, commandList, panel.Enabled, includeDisabled, includeImages);
        }

        return commandList
            .GroupBy(c => c.Id)
            .Select(g => g.FirstOrDefault(command => command.Enabled) ?? g.First())
            .ToList();
    }

    /// <summary>
    ///     Processes individual ribbon items based on their type with specialized handling.
    /// </summary>
    private static void ProcessRibbonItem(RibbonItem item,
        DiscoveredPanel panel,
        List<DiscoveredCommand> commandList,
        bool parentEnabled,
        bool includeDisabled,
        bool includeImages
    ) {
        var enabled = parentEnabled && item.IsEnabled;
        if (!item.IsVisible || (!includeDisabled && !enabled)) return;

        var itemType = item.GetType().Name;
        var children = GetContainerChildren(item, itemType);
        if (children is not null) {
            var hasChildren = false;
            foreach (var child in children.OfType<RibbonItem>()) {
                hasChildren = true;
                ProcessRibbonItem(child, panel, commandList, enabled, includeDisabled, includeImages);
            }
            if (hasChildren) return;
        }

        commandList.Add(new DiscoveredCommand {
            Id = item.Id ?? "",
            Name = item.Name ?? "",
            Text = item.Text ?? "",
            ToolTip = item.ToolTip,
            Description = item.Description ?? "",
            ToolTipResolver = item.ToolTipResolver,
            Tab = panel.Tab?.Title ?? string.Empty,
            Panel = panel.Cookie,
            ItemType = itemType,
            Enabled = enabled,
            Image = includeImages ? ReadImage(item) : null
        });
    }

    private static ImageSource? ReadImage(RibbonItem item) {
        try { return item.LargeImage ?? item.Image; }
        catch (Exception) { return null; } // A ribbon image can depend on unavailable theme resources.
    }

    // Ribbon images are frozen theme resources: one encode per image, not one per command-list read.
    // The list is re-read while a Page follows the catalog, and PNG encoding was most of each read
    // on Revit's UI thread (2026-12-01: 205 reads, median 813 ms). A theme swap brings new images.
    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<ImageSource, EncodedIcon> Icons = new();
    private sealed record EncodedIcon(string? Base64);

    // Only a frozen image is cached: a mutable one can change its pixels in place.
    private static string? EncodeIcon(ImageSource? image) =>
        image is null ? null
        : image.IsFrozen ? Icons.GetValue(image, source => new EncodedIcon(EncodePng(source))).Base64
        : EncodePng(image);

    private static string? EncodePng(ImageSource image) {
        try {
            if (image is not BitmapSource bitmap || bitmap.PixelWidth is <= 0 or > 256 ||
                bitmap.PixelHeight is <= 0 or > 256) return null;
            var scale = 32d / Math.Max(bitmap.PixelWidth, bitmap.PixelHeight);
            if (scale < 1) bitmap = new TransformedBitmap(bitmap, new ScaleTransform(scale, scale));
            var encoder = new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(bitmap));
            using var output = new MemoryStream();
            encoder.Save(output);
            return output.Length <= 8192
                ? Convert.ToBase64String(output.GetBuffer(), 0, (int)output.Length)
                : null;
        } catch (Exception) { return null; } // An unusable image leaves the command row available.
    }
}

public class DiscoveredTab {
    /// <summary> Name, what you see in UI. RibbonTab.Title, DefaultTitle, AutomationName are always same</summary>
    public string Name { get; set; } = string.Empty;

    /// <summary> Internal ID, not sure what it's used for</summary>
    public string Id { get; set; } = string.Empty;

    /// <summary> Panels contained within the tab</summary>
    public RibbonPanelCollection? Panels { get; set; }

    /// <summary> TBD: Not sure what this is, but possibly useful</summary>
    public ICollectionView? DockedPanels { get; set; }

    /// <summary> TBD: Not sure what this is, but possibly useful</summary>
    public RibbonControl? RibbonControl { get; set; }
}

public class DiscoveredPanel {
    /// <summary> The parent tab of this panel</summary>
    public RibbonTab? Tab { get; set; }

    /// <summary> Internal ID, not sure what it's used for and has a strange format</summary>
    public string Cookie { get; set; } = string.Empty;

    /// <summary> Can access Panel items via RibbonPanelSource.Items</summary>
    public RibbonPanelSource? Source { get; set; }
    internal bool Enabled { get; set; } = true;

    /// <summary> TBD: Not sure what this is, but possibly useful</summary>
    public RibbonControl? RibbonControl { get; set; }
}

public class DiscoveredCommand {
    /// <summary>
    ///     ID, if postable then it will be the CommandId found in KeyboardShortcuts.xml.
    ///     i.e. either "SCREAMING_SNAKE_CASE" for internal PostableCommand's
    ///     or the "CustomCtrl_%.." format for external addin commands.
    ///     There are often near duplicates, like ID_OBJECTS_FAMSYM and ID_OBJECTS_FAMSYM_RibbonListButton
    ///     It is also often empty or not a commandId at all.
    /// </summary>
    public string Id { get; set; } = string.Empty;

    /// <summary>
    ///     Human-readable name of the command, often empty.
    ///     If empty, this.Text may be non-empty. Both may also be empty.
    /// </summary>
    public string Name { get; set; } = string.Empty;

    /// <summary>
    ///     Another type of name, always similar to Name, often empty.
    ///     RibbonItem.Text, AutomationName, and TextBinding always seem to be same.
    /// </summary>
    public string Text { get; set; } = string.Empty;

    /// <summary> Often empty, look into ToolTipResolver for more information. </summary>
    public object? ToolTip { get; set; }

    /// <summary> The image/icon of the command from the ribbon </summary>
    public ImageSource? Image { get; set; }
    internal bool Enabled { get; set; }

    /// <summary> A standin for tooltip? seems to be non-empty more often than Tooltip is.</summary>
    public string Description { get; set; } = string.Empty;

    public object? ToolTipResolver { get; set; }
    public string Tab { get; set; } = string.Empty;
    public string Panel { get; set; } = string.Empty;

    /// <summary> Type of the item, e.g. RibbonButton, RibbonToggleButton, etc. </summary>
    public string ItemType { get; set; } = string.Empty;
}
