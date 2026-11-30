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
    private const string ChooseFolder = "Choose this project's folder";
    private static readonly (HomeTier Tier, string Wire, string Title)[] Tiers = [
        (HomeTier.Firm, "firm", "Firm"),
        (HomeTier.Project, "project", "Project"),
        (HomeTier.User, "user", "Mine")
    ];
    private readonly CancellationTokenSource _lifetime = new();
    private CancellationTokenSource? _opening;
    private CapabilityTarget? _target;
    private ContextMenu? _menu;
    private readonly Dictionary<string, LeadingControl> _controls = new();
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
        this._controls.Clear();
        foreach (var (tier, _, _) in Tiers) owner.Strip(tier).SetContent(null, null);
    }

    private async Task<bool> CurrentAsync(UIApplication app, CapabilityTarget target, CancellationToken ct) {
        try {
            return !ct.IsCancellationRequested && this._target == target &&
                await PaletteThreading.RunRevitAsync(() => CapabilityTarget.Capture(app), ct) == target &&
                !ct.IsCancellationRequested && this._target == target;
        } catch (Exception error) {
            if (!ct.IsCancellationRequested) Log.Debug(error, "Could not confirm the active Revit toolbar target");
            return false;
        }
    }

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
            var strip = owner.Strip(tier);
            var row = read.Tiers.Single(candidate => candidate.Tier == wire);
            if (!this._controls.TryGetValue(wire, out var control)) {
                control = new();
                control.Button.Click += async (_, _) => {
                    if (control.ChoosingFolder) await this.PickFolderAsync(app, target, strip, control, ct);
                    else await this.PickAsync(app, target, strip, wire, control, ct);
                };
                this._controls.Add(wire, control);
            }
            var choosingFolder = tier == HomeTier.Project && read.ProjectHome == "needs-folder";
            if (choosingFolder && this._menu is { } menu && menu.PlacementTarget == control.Button)
                menu.IsOpen = false;
            control.Present(choosingFolder, title, row.Refusal);
            var page = choosingFolder ? null : CapabilityCatalogClient.SameOrigin(read.Host, row.Href);
            strip.SetContent(page, control);
        }
    }

    private async Task PickAsync(UIApplication app, CapabilityTarget target, RibbonStripHost strip, string tier,
        LeadingControl control, CancellationToken ct) {
        if (this._working || ct.IsCancellationRequested) return;
        var gear = control.Button;
        var revision = this._revision;
        gear.IsEnabled = false;
        try {
            var pages = (await CapabilityCatalogClient.FindAsync(target, ct))
                .Where(row => row.Kind == "page").ToArray();
            var read = await ToolbarContentClient.ReadAsync(target, ct, new() {
                ["tier"] = tier, ["keys"] = new JArray(pages.Select(page => page.Key))
            });
            if (!await this.CurrentAsync(app, target, ct) || this._working || revision != this._revision ||
                control.ChoosingFolder || !gear.IsVisible)
                return;
            var setting = read.Tiers.Single(row => row.Tier == tier);
            var eligible = (read.Eligible ?? []).ToHashSet(StringComparer.Ordinal);
            var canSetPage = tier != "project" || read.ProjectHome == "ready";
            if (this._menu is { } previous) previous.IsOpen = false;
            var menu = this._menu = new ContextMenu {
                PlacementTarget = gear, Placement = PlacementMode.Bottom, MaxHeight = 260
            };
            if (setting.Refusal is { } refusal)
                menu.Items.Add(new MenuItem { Header = refusal, IsEnabled = false });
            void AddPageItem(MenuItem item, string? key) {
                item.Click += async (_, _) => await this.ApplyAsync(app, target, strip, control, "settings.tiers.write", new() {
                    ["owner"] = "toolbar", ["tier"] = tier, ["path"] = new JArray("ribbon"),
                    ["value"] = key is null ? JValue.CreateNull() : new JValue(key), ["expectedSha256"] = setting.Sha256
                }, ct);
                menu.Items.Add(item);
            }
            foreach (var page in pages.Where(page => eligible.Contains(page.Key)).OrderBy(page => page.Title))
                AddPageItem(new() { Header = page.Title, ToolTip = page.Key, IsEnabled = canSetPage && setting.Key != page.Key },
                    page.Key);
            if (eligible.Count == 0)
                menu.Items.Add(new MenuItem { Header = "No Pages available for this tier", IsEnabled = false });
            menu.Items.Add(new Separator());
            AddPageItem(new() {
                Header = "Clear toolbar Page",
                IsEnabled = canSetPage && (setting.Key is not null || (setting.Refusal is not null && setting.Sha256 is not null))
            }, null);
            if (tier == "project") {
                var item = new MenuItem { Header = "Change project folder", IsEnabled = read.ProjectHome == "ready" };
                item.Click += async (_, _) => await this.PickFolderAsync(app, target, strip, control, ct);
                menu.Items.Add(item);
            }
            gear.IsEnabled = true;
            menu.IsOpen = true;
        } catch (Exception error) {
            if (await this.CurrentAsync(app, target, ct) && revision == this._revision && !control.ChoosingFolder && gear.IsVisible)
                ReportStatus(strip, control, error.Message);
        } finally {
            gear.IsEnabled = true;
        }
    }

    private async Task PickFolderAsync(UIApplication app, CapabilityTarget target, RibbonStripHost strip,
        LeadingControl control, CancellationToken ct) {
        if (this._working || ct.IsCancellationRequested) return;
        if (this._menu is { IsOpen: true } menu) menu.IsOpen = false;
        var dialog = new OpenFolderDialog { Title = ChooseFolder };
        if (dialog.ShowDialog() == true)
            await this.ApplyAsync(app, target, strip, control, "project.home.set", new() { ["path"] = dialog.FolderName }, ct);
    }

    private static void ReportStatus(RibbonStripHost strip, LeadingControl control, string? status) {
        control.Report(status);
        strip.FitWidth();
    }

    private async Task ApplyAsync(UIApplication app, CapabilityTarget target, RibbonStripHost strip,
        LeadingControl control, string key, JObject input, CancellationToken ct) {
        if (this._working || ct.IsCancellationRequested) return;
        this._working = true;
        this._revision++;
        control.Button.IsEnabled = false;
        try {
            if (!await this.CurrentAsync(app, target, ct)) return;
            var folder = key == "project.home.set";
            ReportStatus(strip, control, folder ? "Setting project folder…" : null);
            var problem = await ToolbarContentClient.ApplyAsync(key, target, input, this._lifetime.Token);
            var read = problem is null && !ct.IsCancellationRequested
                ? await ToolbarContentClient.ReadAsync(target, ct) : null;
            if (!await this.CurrentAsync(app, target, ct)) return;
            if (folder && read is { ProjectHome: not "ready" })
                problem = "The folder was saved. The toolbar has yet to confirm the project home.";
            ReportStatus(strip, control, problem);
            if (problem is null && read is not null)
                this.Render(app, target, read, ct);
        } catch (Exception error) {
            if (await this.CurrentAsync(app, target, ct))
                ReportStatus(strip, control, error.Message);
        } finally {
            this._working = false;
            this._nextRead = 0;
            control.Button.IsEnabled = true;
        }
    }

    private sealed class LeadingControl : StackPanel {
        private readonly TextBlock _status = new() {
            MaxWidth = 160, MaxHeight = 32, TextTrimming = TextTrimming.CharacterEllipsis, TextWrapping = TextWrapping.Wrap,
            Visibility = System.Windows.Visibility.Collapsed
        };
        private string? _actionStatus;
        private string? _refusal;

        internal LeadingControl() {
            this.Children.Add(this.Button);
            this.Children.Add(this._status);
            AutomationProperties.SetLiveSetting(this._status, AutomationLiveSetting.Polite);
        }

        internal Button Button { get; } = new() { HorizontalAlignment = HorizontalAlignment.Left };
        internal bool ChoosingFolder { get; private set; }

        internal void Present(bool choosingFolder, string title, string? refusal) {
            this.ChoosingFolder = choosingFolder;
            this.Margin = new Thickness(choosingFolder ? 4 : 0);
            this.Button.Content = choosingFolder ? ChooseFolder : "⚙";
            this.Button.Width = choosingFolder ? double.NaN : 24;
            this.Button.Height = choosingFolder ? double.NaN : 24;
            AutomationProperties.SetName(this.Button, choosingFolder ? ChooseFolder : $"{title} toolbar settings");
            this._refusal = refusal;
            this.UpdateHelp();
        }

        internal void Report(string? status) {
            this._actionStatus = status;
            this._status.Text = status;
            this._status.ToolTip = status;
            this._status.Visibility = status is null ? System.Windows.Visibility.Collapsed : System.Windows.Visibility.Visible;
            this.UpdateHelp();
        }

        private void UpdateHelp() {
            var help = this._actionStatus ?? this._refusal;
            this.Button.ToolTip = help ?? AutomationProperties.GetName(this.Button);
            AutomationProperties.SetHelpText(this.Button, help ?? "");
        }
    }

    public void Dispose() {
        this._lifetime.Cancel();
        this.Reset(null);
        this._lifetime.Dispose();
    }
}
