using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;
using Pe.App.Analytics;
using Pe.App.Commands.Palette.CommandPalette;
using Pe.App.Host;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Ui.Core;
using Pe.Revit.Ui.Core.Services;
using Pe.Revit.Ui.ViewModels;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Diagnostics;
using System.Windows;
using System.Windows.Input;
using System.Windows.Threading;
using PaletteControl = Pe.Revit.Ui.Components.Palette;

namespace Pe.App.Commands.Palette;

[Transaction(TransactionMode.Manual)]
public class CmdPltCommands : IExternalCommand {
    internal const string Title = "Do";

    public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements) =>
        Show(commandData.Application);

    internal static Result Show(UIApplication uiapp) {
        if (!PaletteDock.TrySummonDocked(Title))
            new CatalogPalette(uiapp).Show();
        return Result.Succeeded;
    }

    private sealed class CatalogPalette(UIApplication uiapp) {
        private readonly IDocumentTracker? _documents = DocumentTrackerAccessor.Current;
        private readonly DispatcherTimer _probe = new() { Interval = TimeSpan.FromMilliseconds(750) };
        private CapabilityPaletteItem[] _rows = [];
        private CapabilityTarget? _target;
        private CancellationTokenSource? _scope;
        private CancellationTokenSource? _catalog;
        private PaletteControl _palette = null!;
        private PaletteViewModel<CapabilityPaletteItem> _viewModel = null!;
        private bool _busy;
        private bool _probing;
        private readonly Stopwatch _clock = Stopwatch.StartNew();
        private long _refreshAt;
        private string _sourceText = "";
        private string _activityText = "";
        private bool _catalogUnavailable;

        private void ShowStatus() =>
            this._viewModel.StatusText = string.Join(" | ",
                new[] { this._activityText, this._sourceText }.Where(text => text.Length != 0));

        internal void Show() {
            var window = PaletteFactory.Create(Title, new PaletteOptions<CapabilityPaletteItem> {
                Persistence = (StorageClient.Default.Module(nameof(CmdPltCommands)), item => item.Key),
                SearchConfig = SearchConfig.AllFields(),
                Tabs = [
                    new("Actions", () => this._rows.Where(item => item.Kind != "script"),
                        this.Action("Run")),
                    new("Scripts", () => this._rows.Where(item => item.Kind == "script"),
                        this.Action("Run safe (discard changes)", "safe"),
                        this.Action("Run full (use declared mode)", "full", ModifierKeys.Control)) {
                        FilterKeySelector = item => item.Row.Package?.Id ?? string.Empty
                    }
                ]
            });
            this._palette = (PaletteControl)window.ContentControl!;
            this._viewModel = (PaletteViewModel<CapabilityPaletteItem>)this._palette.DataContext;
            this._palette.IsVisibleChanged += this.OnVisibilityChanged;
            this._probe.Tick += this.OnProbe;
            window.Show();
        }

        private PaletteAction<CapabilityPaletteItem> Action(string name, string? mode = null,
            ModifierKeys modifiers = ModifierKeys.None) => new() {
            Name = name,
            Modifiers = modifiers,
            CanExecute = item => !this._catalogUnavailable && item.Refusal is null,
            ExecuteOnUiAsync = item => this.ActAsync(item, mode)
        };

        private void OnVisibilityChanged(object sender, DependencyPropertyChangedEventArgs args) {
            if ((bool)args.NewValue) {
                this._viewModel.StatusText = "Connecting to the host…";
                if (this._documents is not null) this._documents.ViewActivated += this.OnViewActivated;
                this._probe.Start();
                this.OnProbe(this, EventArgs.Empty);
            } else {
                this._probe.Stop();
                if (this._documents is not null) this._documents.ViewActivated -= this.OnViewActivated;
                this.ClearScope();
                this._target = null;
            }
        }

        private void OnViewActivated(TrackedDocument document, ElementId view) =>
            this.ObserveTarget(CapabilityTarget.Capture(uiapp), viewActivated: true);

        private async void OnProbe(object? sender, EventArgs args) {
            if (this._probing) return;
            this._probing = true;
            try {
                // Poll for bridge startup, reconnect, and scope changes that do not activate a view.
                await PaletteThreading.RunRevitAsync(() => {
                    if (this._palette.IsVisible) this.ObserveTarget(CapabilityTarget.Capture(uiapp));
                    return true;
                }, CancellationToken.None);
            } catch (Exception ex) {
                Log.Debug(ex, "Could not observe the Do palette target.");
            } finally {
                this._probing = false;
            }
        }

        private void ObserveTarget(CapabilityTarget target, bool viewActivated = false) {
            var sameTarget = target == this._target;
            if (sameTarget && (this._catalog is not null ||
                (!viewActivated && this._clock.ElapsedMilliseconds < this._refreshAt))) return;
            if (!sameTarget) {
                this.ClearScope();
                this._target = target;
            }
            if (target.Session is null) {
                this._viewModel.StatusText = "Waiting for the host to connect and identify this Revit target…";
                return;
            }


            if (this._rows.Length == 0 && !this._busy) this._viewModel.StatusText = "Loading actions…";
            var scope = (this._scope ??= new()).Token;
            this._catalog = new();
            var ct = this._catalog.Token;
            // HTTP must start after the Revit callback returns. The host can call back into that queue.
            _ = this._palette.Dispatcher.InvokeAsync(() => this.LoadAsync(target, scope, ct, sameTarget && viewActivated));
        }

        private void CancelCatalog() {
            this._catalog?.Cancel();
            this._catalog?.Dispose();
            this._catalog = null;
        }

        private void ClearScope() {
            this.CancelCatalog();
            this._scope?.Cancel();
            this._scope?.Dispose();
            this._scope = null;
            this._busy = false;
            this._refreshAt = 0;
            this._sourceText = "";
            this._activityText = "";
            this._catalogUnavailable = false;
            this._rows = [];
            this._viewModel.RefreshItems();
        }

        private async Task LoadAsync(CapabilityTarget target, CancellationToken scope, CancellationToken ct,
            bool revalidate) {
            try {
                if (ct.IsCancellationRequested) return;
                var catalog = await CapabilityCatalogClient.FindAsync(target, ct, revalidate: revalidate);
                if (!await this.IsCurrentAsync(target, ct) || ct.IsCancellationRequested) return;
                var previous = this._rows.ToDictionary(item => item.Key, StringComparer.Ordinal);
                var keys = new HashSet<string>(StringComparer.Ordinal);
                var rows = catalog.Rows.Where(row => row.Kind is "op" or "script" or "page" or "tool" or "revit")
                    .Where(row => keys.Add(row.Key))
                    .Select(row => previous.TryGetValue(row.Key, out var item) && item.Matches(row)
                        ? item : new CapabilityPaletteItem(row, target, scope)).ToArray();
                if (!rows.SequenceEqual(this._rows)) {
                    this._rows = rows;
                    this._viewModel.RefreshItems(item => item.Key);
                }
                this._catalogUnavailable = false;
                this._sourceText = string.Join(" | ", catalog.Sources
                    .Where(source => (source.Key is "catalog" or "Revit commands" or "packages" or "pages") &&
                        source.Value is { State: "unknown", Reason: not null })
                    .Select(source => $"{source.Key}: {source.Value.Reason}"));
                if (rows.Length == 0 && this._sourceText.Length == 0)
                    this._sourceText = "No actions for this target.";
                this._refreshAt = this._clock.ElapsedMilliseconds + 2_000;
                this.ShowStatus();
            } catch (Exception ex) {
                if (ct.IsCancellationRequested) return;
                this._catalogUnavailable = true;
                this._sourceText = $"Could not refresh actions. {ex.Message}";
                this._refreshAt = this._clock.ElapsedMilliseconds + 5_000;
                this.ShowStatus();
                Log.Warning(ex, "Do palette catalog read failed.");
            } finally {
                if (!ct.IsCancellationRequested) this.CancelCatalog();
            }
        }

        private async Task ActAsync(CapabilityPaletteItem item, string? mode) {
            if (this._catalogUnavailable || this._busy || this._scope is not { } scope || this._target is not { } target ||
                item.Scope != scope.Token ||
                this._rows.FirstOrDefault(row => row.Key == item.Key) is not { Refusal: null } current) return;
            item = current;
            this._busy = true;
            var ct = scope.Token;
            this._activityText = $"Running {item.TextPrimary}…";
            this.ShowStatus();
            try {
                if (!await this.IsCurrentAsync(target, ct)) return;
                var outcome = await CapabilityCatalogClient.ActAsync(item.Key, target, ct, mode);
                if (!await this.IsCurrentAsync(target, ct) || ct.IsCancellationRequested) return;
                this._activityText = Describe(item, outcome);
                this.ShowStatus();
                if (item.Kind == "revit")
                    RevitReceipts.PaletteAction(ReceiptPaletteTab.Commands, outcome.Kind == "posted");
                if (item.Kind == "script")
                    RevitReceipts.PaletteAction(ReceiptPaletteTab.Scripts,
                        mode: mode != "full" || item.Row.Mode == "ReadOnly" ? ReceiptPaletteMode.ReadOnly : ReceiptPaletteMode.Write);
            } catch (Exception ex) {
                if (ct.IsCancellationRequested) return;
                this._activityText = ex.Message;
                this.ShowStatus();
                Log.Warning(ex, "Do palette action failed for {CapabilityKey}", item.Key);
            } finally {
                if (!ct.IsCancellationRequested) this._busy = false;
            }
        }

        private async Task<bool> IsCurrentAsync(CapabilityTarget target, CancellationToken ct) {
            if (ct.IsCancellationRequested) return false;
            var active = await PaletteThreading.RunRevitAsync(() => CapabilityTarget.Capture(uiapp), ct);
            return !ct.IsCancellationRequested && this._palette.IsVisible && target == active;
        }

        private static string Describe(CapabilityPaletteItem item, CapabilityActOutcome outcome) {
            var receipt = outcome.Result?.Receipt;
            return outcome.Kind switch {
                "refused" => outcome.Reason ?? "The host refused this action.",
                "posted" => $"Posted {item.TextPrimary}.",
                "opened" => outcome.TryOpen() ? $"Opened {item.TextPrimary}." : "Could not open the destination in the browser.",
                "executed" when receipt is null => $"Completed {item.TextPrimary}.",
                "executed" when (string?)receipt["state"] == "succeeded" =>
                    $"Completed {item.TextPrimary}. Receipt {(string?)receipt["id"]}",
                "executed" => $"{(string?)receipt["error"] ?? (string?)receipt["state"]}. Receipt {(string?)receipt["id"]}",
                _ => "The host returned an unrecognized action outcome."
            };
        }
    }
}
