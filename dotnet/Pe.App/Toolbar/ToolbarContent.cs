using Microsoft.Win32;
using Pe.App.Host;
using Pe.App.Shell;
using Pe.Shared.Product;
using Serilog;
using System.Text.Json.Nodes;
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
    private ToolbarOpening? _opening;
    private CapabilityTarget? _target;
    private ContextMenu? _menu;
    private readonly Dictionary<string, LeadingControl> _controls = new();

    private static (string Label, (string Header, JsonObject? Input)[] Choices)? Question(RibbonRead read) => read.ProjectHome switch {
        "needs-folder" => (ChooseFolder, []),
        "rebind" => ("Confirm this project's folder", [
            ($"Keep {read.ProjectFolder} as this project's folder", new() { ["path"] = read.ProjectFolder }),
            ("Choose a different folder…", null)
        ]),
        "moved-or-copy" => ("Was this model moved or copied?", [
            ("It was moved or renamed. Keep its recorded decisions.", new() { ["answer"] = "moved" }),
            ("It is a copy. Give it its own decisions, starting from the original's.", new() { ["answer"] = "copy" })
        ]),
        _ => null
    };
    internal bool IsTarget(CapabilityTarget target) => this._target == target;
    internal CapabilityTarget? Target => this._target;

    internal void Observe(UIApplication app, CapabilityTarget target, bool renew) {
        if (renew || target != this._target) this.Reset(target);
        if (target.Session is null || this._opening is not { } opening || !opening.TryBeginRead(Environment.TickCount64))
            return;
        var revision = opening.Revision;
        _ = owner.Dispatcher.InvokeAsync(() => this.RefreshAsync(app, target, opening, revision));
    }

    private void Reset(CapabilityTarget? target) {
        this._opening?.Dispose();
        this._opening = target is null ? null : new();
        this._target = target;
        if (this._menu is { } menu) menu.IsOpen = false;
        this._menu = null;
        this._controls.Clear();
        foreach (var (tier, _, _) in Tiers) owner.Strip(tier).SetContent(null, null);
    }

    private async Task<bool> CurrentAsync(UIApplication app, CapabilityTarget target, CancellationToken ct) {
        try {
            return !ct.IsCancellationRequested && this._target == target &&
                PeAppShell.TaskQueue is { } queue &&
                await queue.InvokeAsync((_, _) => CapabilityTarget.Capture(app), cancellationToken: ct) == target &&
                !ct.IsCancellationRequested && this._target == target;
        } catch (Exception error) {
            if (!ct.IsCancellationRequested) Log.Debug(error, "Could not confirm the active Revit toolbar target");
            return false;
        }
    }

    private async Task RefreshAsync(UIApplication app, CapabilityTarget target, ToolbarOpening opening, int revision) {
        var ct = opening.Token;
        try {
            if (ct.IsCancellationRequested) return;
            var read = await ToolbarContentClient.ReadAsync(target, ct);
            if (await this.CurrentAsync(app, target, ct) && opening.CanRender(revision))
                this.Render(app, target, read, opening);
        } catch (Exception error) {
            if (!ct.IsCancellationRequested) Log.Debug(error, "Could not refresh Revit toolbar tiers");
        } finally {
            opening.CompleteRead(Environment.TickCount64);
        }
    }

    private void Render(UIApplication app, CapabilityTarget target, RibbonRead read, ToolbarOpening opening) {
        foreach (var (tier, wire, title) in Tiers) {
            var strip = owner.Strip(tier);
            var row = read.Tiers.Single(candidate => candidate.Tier == wire);
            if (!this._controls.TryGetValue(wire, out var control)) {
                control = new();
                control.Button.Click += async (_, _) => {
                    if (control.Choices is { } choices) await this.AskAsync(app, target, control, opening, choices);
                    else await this.PickAsync(app, target, wire, control, opening);
                };
                this._controls.Add(wire, control);
            }
            var question = tier == HomeTier.Project ? Question(read) : null;
            if (question?.Label != control.Asking && this._menu is { } menu && menu.PlacementTarget == control.Button)
                menu.IsOpen = false;
            control.Present(question?.Label, question?.Choices, title, row.Refusal);
            var page = question is null ? ToolbarPageNavigation.SameOrigin(read.Host, row.Href) : null;
            if (page is not null && target.Session is { } session)
                page = ToolbarPageNavigation.InView(page, "revit-strip", session);
            strip.SetContent(page, control, async gear => await this.PickAsync(app, target, wire, control, opening, gear));
        }
    }

    private async Task PickAsync(UIApplication app, CapabilityTarget target, string tier,
        LeadingControl control, ToolbarOpening opening, Button? invokingGear = null) {
        var ct = opening.Token;
        if (!opening.CanAct) return;
        var gear = invokingGear ?? control.Button;
        var revision = opening.Revision;
        gear.IsEnabled = false;
        try {
            var pages = (await CapabilityCatalogClient.FindAsync(target, ct))
                .Where(row => row.Kind == "page").ToArray();
            var keys = new JsonArray();
            foreach (var page in pages) keys.Add(page.Key);
            var read = await ToolbarContentClient.ReadAsync(target, ct, new JsonObject {
                ["tier"] = tier, ["keys"] = keys
            });
            if (!await this.CurrentAsync(app, target, ct) || !opening.CanRender(revision) ||
                control.Asking is not null || !gear.IsVisible)
                return;
            var setting = read.Tiers.Single(row => row.Tier == tier);
            var eligible = (read.Eligible ?? []).ToHashSet(StringComparer.Ordinal);
            var canSetPage = tier != "project" || read.ProjectSettingsHomeId is not null;
            if (this._menu is { } previous) previous.IsOpen = false;
            var menu = this._menu = new ContextMenu {
                PlacementTarget = gear, Placement = PlacementMode.Bottom, MaxHeight = 260
            };
            if (setting.Refusal is { } refusal)
                menu.Items.Add(new MenuItem { Header = refusal, IsEnabled = false });
            void AddPageItem(MenuItem item, string? key) {
                JsonObject input = new() {
                    ["owner"] = "toolbar", ["tier"] = tier, ["path"] = new JsonArray("ribbon"),
                    ["value"] = key is null ? null : JsonValue.Create(key), ["expectedSha256"] = setting.Sha256
                };
                if (tier == "project") input["expectedHomeId"] = read.ProjectSettingsHomeId;
                item.Click += async (_, _) => await this.ApplyAsync(app, target, control, "settings.tiers.write", input, opening);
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
                item.Click += async (_, _) => await this.PickFolderAsync(app, target, control, opening);
                menu.Items.Add(item);
            }
            gear.IsEnabled = true;
            menu.IsOpen = true;
        } catch (Exception error) {
            if (await this.CurrentAsync(app, target, ct) && opening.CanRender(revision) && control.Asking is null && gear.IsVisible)
                control.Report(error.Message, failed: true);
        } finally {
            gear.IsEnabled = true;
        }
    }

    private async Task AskAsync(UIApplication app, CapabilityTarget target, LeadingControl control,
        ToolbarOpening opening, (string Header, JsonObject? Input)[] choices) {
        if (choices.Length == 0) {
            await this.PickFolderAsync(app, target, control, opening);
            return;
        }
        if (!opening.CanAct) return;
        if (this._menu is { } previous) previous.IsOpen = false;
        var menu = this._menu = new ContextMenu { PlacementTarget = control.Button, Placement = PlacementMode.Bottom };
        foreach (var (header, input) in choices) {
            var item = new MenuItem { Header = header };
            item.Click += async (_, _) => await (input is null
                ? this.PickFolderAsync(app, target, control, opening)
                : this.ApplyAsync(app, target, control, input.ContainsKey("answer") ? "project.home.answer" : "project.home.set", input, opening));
            menu.Items.Add(item);
        }
        menu.IsOpen = true;
    }

    private async Task PickFolderAsync(UIApplication app, CapabilityTarget target,
        LeadingControl control, ToolbarOpening opening) {
        if (!opening.CanAct) return;
        if (this._menu is { IsOpen: true } menu) menu.IsOpen = false;
        var dialog = new OpenFolderDialog { Title = ChooseFolder };
        if (dialog.ShowDialog() == true)
            await this.ApplyAsync(app, target, control, "project.home.set", new() { ["path"] = dialog.FolderName }, opening);
    }

    private async Task ApplyAsync(UIApplication app, CapabilityTarget target,
        LeadingControl control, string key, JsonObject input, ToolbarOpening opening) {
        if (!opening.TryBeginAction()) return;
        var ct = opening.Token;
        control.Button.IsEnabled = false;
        try {
            if (!await this.CurrentAsync(app, target, ct)) return;
            var folder = key != "settings.tiers.write";
            control.Report(folder ? "Writing to Project Information…" : null, failed: false);
            var problem = await ToolbarContentClient.ApplyAsync(key, target, input, this._lifetime.Token);
            var read = problem is null && !ct.IsCancellationRequested
                ? await ToolbarContentClient.ReadAsync(target, ct) : null;
            if (!await this.CurrentAsync(app, target, ct)) return;
            if (folder && read is { ProjectHome: not "ready" })
                problem = "Project Information was written. The toolbar has yet to confirm the project home.";
            control.Report(problem, failed: problem is not null);
            if (problem is null && read is not null)
                this.Render(app, target, read, opening);
        } catch (Exception error) {
            if (await this.CurrentAsync(app, target, ct))
                control.Report(error.Message, failed: true);
        } finally {
            opening.CompleteAction();
            control.Button.IsEnabled = true;
        }
    }

    private sealed class LeadingControl : StackPanel {
        private readonly TextBlock _label = new() {
            HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center
        };
        private readonly System.Windows.Shapes.Ellipse _failureMark = new() {
            Width = 6, Height = 6, Fill = System.Windows.Media.Brushes.Firebrick, IsHitTestVisible = false,
            HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top,
            Visibility = System.Windows.Visibility.Collapsed
        };
        private string? _actionStatus;
        private bool _actionFailed;
        private string? _refusal;

        internal LeadingControl() {
            this.Button.Content = new System.Windows.Controls.Grid { Children = { this._label, this._failureMark } };
            this.Children.Add(this.Button);
        }

        internal Button Button { get; } = new() { HorizontalAlignment = HorizontalAlignment.Left };
        internal string? Asking { get; private set; }
        internal (string Header, JsonObject? Input)[]? Choices { get; private set; }

        internal void Present(string? asking, (string Header, JsonObject? Input)[]? choices, string title, string? refusal) {
            (this.Asking, this.Choices) = (asking, choices);
            this.Margin = new Thickness(asking is null ? 0 : 4);
            this._label.Text = asking ?? "⚙";
            this.Button.Width = asking is null ? 24 : double.NaN;
            this.Button.Height = asking is null ? 24 : double.NaN;
            AutomationProperties.SetName(this.Button, asking ?? $"{title} toolbar settings");
            this._refusal = refusal;
            this.UpdateHelp();
        }

        internal void Report(string? status, bool failed) {
            this._actionStatus = status;
            this._actionFailed = failed && status is not null;
            this.UpdateHelp();
        }

        private void UpdateHelp() {
            var help = this._actionStatus ?? this._refusal;
            this.Button.ToolTip = help ?? AutomationProperties.GetName(this.Button);
            AutomationProperties.SetHelpText(this.Button, help ?? "");
            this._failureMark.Visibility = this._actionFailed || (this._actionStatus is null && this._refusal is not null)
                ? System.Windows.Visibility.Visible : System.Windows.Visibility.Collapsed;
        }
    }

    public void Dispose() {
        this._lifetime.Cancel();
        this.Reset(null);
        this._lifetime.Dispose();
    }
}
