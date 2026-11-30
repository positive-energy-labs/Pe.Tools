using Microsoft.Win32;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Revit.Ui.Core;
using Pe.Shared.Product;
using Serilog;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using UIApplication = Autodesk.Revit.UI.UIApplication;

namespace Pe.App.Toolbar;

internal sealed class ToolbarContent(ToolbarWebViews owner) : IDisposable {
    private static readonly (HomeTier Tier, string Wire, string Title)[] Tiers = [
        (HomeTier.Firm, "firm", "Firm"),
        (HomeTier.Project, "project", "Project"),
        (HomeTier.User, "user", "Mine")
    ];
    private readonly CancellationTokenSource _lifetime = new();
    private CancellationTokenSource? _opening;
    private CapabilityTarget? _target;
    private ContextMenu? _menu;
    private readonly Dictionary<string, Button> _gears = new();
    private StackPanel? _chooser;
    private TextBlock? _folderStatus;
    private bool _working;
    private bool _reading;
    private long _nextRead;
    private int _revision;

    internal bool IsTarget(CapabilityTarget target) => this._target == target;

    internal void Observe(UIApplication app) {
        var target = CapabilityTarget.Capture(app);
        if (target != this._target) this.Reset(target);
        if (target.Session is null || this._working || this._reading || Environment.TickCount64 < this._nextRead) return;
        this._reading = true;
        var ct = this._opening!.Token;
        var revision = this._revision;
        _ = owner.Dispatcher.InvokeAsync(() => this.RefreshAsync(app, target, revision, ct));
    }

    private void Reset(CapabilityTarget? target) {
        this._opening?.Cancel();
        this._opening?.Dispose();
        this._opening = target is null ? null : new();
        this._target = target;
        this._reading = false;
        this._nextRead = 0;
        if (this._menu is { } menu) menu.IsOpen = false;
        this._menu = null;
        this._gears.Clear();
        this._chooser = null;
        this._folderStatus = null;
        foreach (var (tier, _, _) in Tiers) owner.Strip(tier).SetContent(null, null);
    }

    private async Task<bool> CurrentAsync(UIApplication app, CapabilityTarget target, CancellationToken ct) =>
        !ct.IsCancellationRequested && this._target == target &&
        await PaletteThreading.RunRevitAsync(() => CapabilityTarget.Capture(app), ct) == target &&
        !ct.IsCancellationRequested && this._target == target;

    private async Task RefreshAsync(UIApplication app, CapabilityTarget target, int revision, CancellationToken ct) {
        try {
            if (ct.IsCancellationRequested) return;
            var read = await ToolbarContentClient.ReadAsync(target, ct);
            if (await this.CurrentAsync(app, target, ct) && !this._working && revision == this._revision)
                this.Render(app, target, read, ct);
        } catch (Exception error) {
            if (!ct.IsCancellationRequested) Log.Debug(error, "Could not refresh Revit toolbar tiers");
        } finally {
            if (!ct.IsCancellationRequested) {
                this._reading = false;
                this._nextRead = Environment.TickCount64 + 5000;
            }
        }
    }

    private void Render(UIApplication app, CapabilityTarget target, RibbonRead read, CancellationToken ct) {
        foreach (var (tier, wire, title) in Tiers) {
            var row = read.Tiers.Single(candidate => candidate.Tier == wire);
            if (tier == HomeTier.Project) {
                if (read.ProjectHome == "needs-folder") {
                    owner.Strip(tier).SetContent(null, this._chooser ??= this.FolderChooser(app, target, ct));
                    continue;
                }
                this._chooser = null;
                this._folderStatus = null;
            }
            var page = CapabilityCatalogClient.SameOrigin(read.Host, row.Href);
            if (page is null && row.Refusal is null) {
                if (this._menu is { } menu && menu.PlacementTarget == this._gears.GetValueOrDefault(wire))
                    menu.IsOpen = false;
                owner.Strip(tier).SetContent(null, null);
                continue;
            }
            if (!this._gears.TryGetValue(wire, out var gear)) {
                gear = new Button { Content = "⚙", Width = 24, Height = 24, VerticalAlignment = VerticalAlignment.Top };
                AutomationProperties.SetName(gear, $"{title} toolbar settings");
                gear.Click += async (_, _) => await this.PickAsync(app, target, wire, gear, ct);
                this._gears.Add(wire, gear);
            }
            gear.ToolTip = row.Refusal ?? $"{title} toolbar settings";
            AutomationProperties.SetHelpText(gear, row.Refusal ?? "");
            owner.Strip(tier).SetContent(page, gear);
        }
    }

    private async Task PickAsync(UIApplication app, CapabilityTarget target, string tier, Button gear, CancellationToken ct) {
        if (this._working || ct.IsCancellationRequested) return;
        gear.IsEnabled = false;
        try {
            var pages = (await CapabilityCatalogClient.FindAsync(target, ct))
                .Where(row => row.Kind == "page").ToArray();
            var read = await ToolbarContentClient.ReadAsync(target, ct, new() {
                ["tier"] = tier, ["keys"] = new JArray(pages.Select(page => page.Key))
            });
            if (!await this.CurrentAsync(app, target, ct) || this._working || !gear.IsVisible) return;
            var setting = read.Tiers.Single(row => row.Tier == tier);
            var eligible = (read.Eligible ?? []).ToHashSet(StringComparer.Ordinal);
            if (this._menu is { } previous) previous.IsOpen = false;
            var menu = this._menu = new ContextMenu {
                PlacementTarget = gear, Placement = PlacementMode.Bottom, MaxHeight = 260
            };
            if (setting.Refusal is { } refusal)
                menu.Items.Add(new MenuItem { Header = refusal, IsEnabled = false });
            foreach (var page in pages.Where(page => eligible.Contains(page.Key)).OrderBy(page => page.Title)) {
                var item = new MenuItem { Header = page.Title, ToolTip = page.Key, IsEnabled = setting.Key != page.Key };
                item.Click += async (_, _) => await this.ApplyAsync(app, target, gear, "settings.tiers.write", new() {
                    ["owner"] = "toolbar", ["tier"] = tier, ["path"] = new JArray("ribbon"),
                    ["value"] = page.Key, ["expectedSha256"] = setting.Sha256
                }, ct);
                menu.Items.Add(item);
            }
            if (eligible.Count == 0)
                menu.Items.Add(new MenuItem { Header = "No Pages available for this tier", IsEnabled = false });
            gear.IsEnabled = true;
            menu.IsOpen = true;
        } catch (Exception error) {
            if (!ct.IsCancellationRequested) {
                gear.ToolTip = error.Message;
                AutomationProperties.SetHelpText(gear, error.Message);
            }
        } finally {
            gear.IsEnabled = true;
        }
    }

    private StackPanel FolderChooser(UIApplication app, CapabilityTarget target, CancellationToken ct) {
        var layout = new StackPanel { Margin = new Thickness(4) };
        var choose = new Button {
            Content = "Choose this project's folder", HorizontalAlignment = HorizontalAlignment.Left
        };
        layout.Children.Add(choose);
        this._folderStatus = new TextBlock { TextTrimming = TextTrimming.CharacterEllipsis, TextWrapping = TextWrapping.Wrap };
        AutomationProperties.SetLiveSetting(this._folderStatus, AutomationLiveSetting.Polite);
        layout.Children.Add(this._folderStatus);
        choose.Click += async (_, _) => {
            if (this._working || ct.IsCancellationRequested) return;
            var dialog = new OpenFolderDialog { Title = "Choose this project's folder" };
            if (dialog.ShowDialog() == true)
                await this.ApplyAsync(app, target, choose, "project.home.set", new() { ["path"] = dialog.FolderName }, ct);
        };
        return layout;
    }

    private async Task ApplyAsync(UIApplication app, CapabilityTarget target, Button button, string key, JObject input, CancellationToken ct) {
        if (this._working || ct.IsCancellationRequested) return;
        this._working = true;
        this._revision++;
        button.IsEnabled = false;
        var folder = key == "project.home.set" ? this._folderStatus : null;
        if (folder is not null) folder.Text = "Setting project folder…";
        string? problem = null;
        try {
            if (!await this.CurrentAsync(app, target, ct)) return;
            problem = await ToolbarContentClient.ApplyAsync(key, target, input, this._lifetime.Token);
            if (!await this.CurrentAsync(app, target, ct)) return;
            if (problem is null) {
                var read = await ToolbarContentClient.ReadAsync(target, ct);
                if (!await this.CurrentAsync(app, target, ct)) return;
                if (folder is not null && read.ProjectHome != "ready")
                    problem = "The folder was saved. The toolbar has yet to confirm the project home.";
                else
                    this.Render(app, target, read, ct);
            }
        } catch (Exception error) {
            problem = error.Message;
        } finally {
            this._working = false;
            this._nextRead = 0;
            button.IsEnabled = true;
            if (!ct.IsCancellationRequested && problem is not null) {
                button.ToolTip = problem;
                AutomationProperties.SetHelpText(button, problem);
                if (folder is not null) {
                    folder.Text = problem;
                    folder.ToolTip = problem;
                }
            }
        }
    }

    public void Dispose() {
        this._lifetime.Cancel();
        this.Reset(null);
        this._lifetime.Dispose();
    }
}
