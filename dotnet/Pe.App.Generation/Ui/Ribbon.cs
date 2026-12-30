using Autodesk.Windows;
using Autodesk.Windows.ToolBars;
using Pe.Shared.RevitData;
using System.Collections;
using System.ComponentModel;
using System.IO;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using RibbonItem = Autodesk.Windows.RibbonItem;

namespace Pe.App.Generation.Ui;

public class Ribbon {
    private static readonly HashSet<string> ContainerTypes = [
        "RibbonFoldPanel",
        "RibbonRowPanel",
        "RibbonSplitButton",
        "RibbonMenuButton",
        "RibbonChecklistButton",
        "RvtMenuSplitButton",
        "SplitRadioGroup",
        "DesignOptionCombo",
        "RibbonMenuItem",
        "SwitchWindowMenuButton"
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

    public static IEnumerable<DiscoveredCommand> GetAllCommands() => GetAllCommands(includeDisabled: false);

    internal static RibbonCommandListData ListCommands(UIApplication uiApp, int maxRows) {
        var commands = GetAllCommands(includeDisabled: true)
            .Where(command => RibbonCommands.IsBuiltinRibbonCommand(command.Id))
            .ToArray();
        var shortcuts = ShortcutsService.Instance;
        var shortcutMetadata = shortcuts.GetAllShortcuts();
        var iconBudget = 2 * 1024 * 1024;
        var rows = new List<RibbonCommandRow>();

        foreach (var command in commands.Take(maxRows)) {
            shortcutMetadata.TryGetValue(command.Id, out var info);
            var path = command.MenuPath ?? (info is { Paths.Count: > 0 }
                ? string.Join("; ", info.Paths)
                : $"{command.Tab} > {command.Panel.Split('_').Last()}");
            var title = string.IsNullOrWhiteSpace(command.Text) ? info?.CommandName ?? command.Name : command.Text;
            if (string.IsNullOrWhiteSpace(title)) title = command.Id;
            var icon = iconBudget > 0 ? EncodeIcon(command.Image) : null;
            if (icon is not null) {
                if (icon.Length <= iconBudget) iconBudget -= icon.Length;
                else icon = null;
            }
            rows.Add(new RibbonCommandRow(command.Id, title, path,
                shortcuts.GetLiveShortcuts(command.Id).FirstOrDefault(),
                command.Enabled && RibbonCommands.IsAvailable(uiApp, command.Id), icon));
        }

        return new RibbonCommandListData(rows,
            new RevitDataResultPage(commands.Length, rows.Count, rows.Count < commands.Length));
    }

    internal static Result<RevitCommandId> ResolvePostableCommand(UIApplication uiApp, string id) {
        if (string.IsNullOrWhiteSpace(id) || !RibbonCommands.IsBuiltinRibbonCommand(id))
            return new InvalidOperationException("Only supported built-in ribbon commands can be posted.");
        return ((CommandRef)id).GetPostableCommandId(uiApp);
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
        var ribbonCommands = new List<DiscoveredCommand>();
        foreach (var panel in GetAllPanels(includeDisabled))
            foreach (var item in panel.Source?.Items ?? Enumerable.Empty<RibbonItem>())
                ProcessRibbonItem(item, panel, ribbonCommands, panel.Enabled, includeDisabled, includeImages);

        return RibbonCommandCatalog.Merge(
            GetQuickAccessCommands(includeImages), GetFileMenuCommands(includeImages), ribbonCommands, GetQuickAccessFallbacks(),
            c => c.Id, c => c.Enabled, (c, fb) => { if (string.IsNullOrWhiteSpace(c.Text)) c.Text = fb.Text; return c; });
    }

    private static IEnumerable<DiscoveredCommand> GetQuickAccessCommands(bool includeImages) {
        if (ComponentManager.QuickAccessToolBar is not { } qat) return [];
        var commands = new List<DiscoveredCommand>();
        Walk(qat.Items);
        Walk(qat.StandardCommands);
        return commands;

        void Walk(IEnumerable<RibbonItem?>? items) {
            foreach (var item in items?.OfType<RibbonItem>() ?? []) {
                var itemType = item.GetType().Name;
                var children = GetContainerChildren(item, itemType)?.OfType<RibbonItem>().ToList();
                if (children is { Count: > 0 }) Walk(children);
                var id = RibbonCommands.MenuCommandId(item.Id ?? "");
                if (!RibbonCommands.IsBuiltinRibbonCommand(id) && item is QuickAccessUndoButton or QuickAccessRedoButton)
                    id = RevitCommandId.LookupPostableCommandId(item is QuickAccessUndoButton ? PostableCommand.Undo : PostableCommand.Redo)?.Name ?? id;
                if (!RibbonCommandCatalog.KeepItem(children is { Count: > 0 }, RibbonCommands.IsBuiltinRibbonCommand(id))) continue;
                commands.Add(new DiscoveredCommand {
                    Id = id, Name = item.Name ?? "", Text = item.Text ?? "", MenuPath = "Quick Access Toolbar",
                    ItemType = itemType, Enabled = true, Image = includeImages ? ReadImage(item) : null
                });
            }
        }
    }

    private static IEnumerable<DiscoveredCommand> GetQuickAccessFallbacks() =>
        new[] { (PostableCommand.Undo, "Undo"), (PostableCommand.Redo, "Redo") }
            .Select(e => (Id: RevitCommandId.LookupPostableCommandId(e.Item1)?.Name, Title: e.Item2))
            .Where(e => !string.IsNullOrWhiteSpace(e.Id))
            .Select(e => new DiscoveredCommand { Id = e.Id!, Name = e.Title, Text = e.Title, MenuPath = "Quick Access Toolbar", Enabled = true });

    private static IEnumerable<DiscoveredCommand> GetFileMenuCommands(bool includeImages) {
        var menu = ComponentManager.ApplicationMenu;
        return menu is null ? [] : Walk([.. menu.MenuContent?.Items ?? [], menu.OptionsButton], []);

        IEnumerable<DiscoveredCommand> Walk(IEnumerable<RibbonItem?> items, string[] parents) =>
            items.OfType<RibbonItem>().Where(item => item.IsVisible).SelectMany(item => Walk(
                item is RibbonMenuItem submenu ? submenu.Items : [], [.. parents, item.Text ?? ""]).Prepend(
                new DiscoveredCommand {
                    Id = RibbonCommands.MenuCommandId(item.Id ?? ""),
                    Name = item.Name ?? "",
                    Text = parents.Length == 0 ? item.Text ?? "" : $"{parents[0]}: {item.Text}",
                    MenuPath = string.Join(" > ", ["File", .. parents]),
                    ItemType = item.GetType().Name,
                    Enabled = true,
                    Image = includeImages ? ReadImage(item) : null
                }));
    }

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
        var children = GetContainerChildren(item, itemType)?.OfType<RibbonItem>().ToList();
        if (children is { Count: > 0 })
            foreach (var child in children)
                ProcessRibbonItem(child, panel, commandList, enabled, includeDisabled, includeImages);

        var id = RibbonCommands.MenuCommandId(item.Id ?? "");
        if (!RibbonCommandCatalog.KeepItem(children is { Count: > 0 }, RibbonCommands.IsBuiltinRibbonCommand(id))) return;

        commandList.Add(new DiscoveredCommand {
            Id = id,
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
        catch (Exception) { return null; }
    }

    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<ImageSource, EncodedIcon> Icons = new();
    private sealed record EncodedIcon(string? Base64);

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
        } catch (Exception) { return null; }
    }
}

public class DiscoveredTab {
    public string Name { get; set; } = string.Empty;

    public string Id { get; set; } = string.Empty;

    public RibbonPanelCollection? Panels { get; set; }

    public ICollectionView? DockedPanels { get; set; }

    public RibbonControl? RibbonControl { get; set; }
}

public class DiscoveredPanel {
    public RibbonTab? Tab { get; set; }

    public string Cookie { get; set; } = string.Empty;

    public RibbonPanelSource? Source { get; set; }
    internal bool Enabled { get; set; } = true;

    public RibbonControl? RibbonControl { get; set; }
}

public class DiscoveredCommand {
    public string Id { get; set; } = string.Empty;

    public string Name { get; set; } = string.Empty;

    public string Text { get; set; } = string.Empty;

    public object? ToolTip { get; set; }

    public ImageSource? Image { get; set; }
    internal bool Enabled { get; set; }

    public string Description { get; set; } = string.Empty;

    public object? ToolTipResolver { get; set; }
    public string Tab { get; set; } = string.Empty;
    public string Panel { get; set; } = string.Empty;
    internal string? MenuPath { get; set; }

    public string ItemType { get; set; } = string.Empty;
}
