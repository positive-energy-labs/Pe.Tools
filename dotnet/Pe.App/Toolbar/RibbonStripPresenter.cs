using Pe.Revit.WebView;
using Autodesk.Windows;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;

namespace Pe.App.Toolbar;

internal interface IRibbonStripPresentation : INotifyPropertyChanged {
    bool HasPanePage { get; }
    bool IsEnabled { get; }
    nint FrameHandle { get; }
    void OpenInPane(Func<bool> canInvoke);
    void OpenSettings(Button gear);
    void FlyoutPresentationChanged(bool shown);
}

// The AdWindows flyout is a per-pixel WPF popup. Its Page affordance must participate in the popup's WPF
// composition and automation tree. The frame still uses AdWindows' own RibbonHwnd template.
internal sealed class RibbonStripPresenter : ContentControl {
    private const string OpenLabel = "Open in pane";
    private static readonly DataTemplateKey FrameTemplateKey = new(typeof(RibbonHwnd));
    private IRibbonStripPresentation? _strip;
    private nint _stateHook;
    private readonly WinEventProc _onStateChanged;

    public RibbonStripPresenter() {
        this._onStateChanged = (_, _, _, objectId, childId, _, _) => {
            if (objectId == 0 && childId == 0) this.UpdateEnabled();
        };
        this.DataContextChanged += (_, _) => this.Present();
        PresentationSource.AddSourceChangedHandler(this, (_, _) => this.Present());
        this.IsEnabledChanged += (_, _) => this.UpdateEnabled();
    }

    internal static DataTemplate CreateTemplate(Type itemType) => new(itemType) {
        VisualTree = new FrameworkElementFactory(typeof(RibbonStripPresenter))
    };

    private void Present() {
        var source = PresentationSource.FromVisual(this) as HwndSource;
        var strip = source is null ? null : this.DataContext as IRibbonStripPresentation;
        if (this._strip != strip) {
            this.LeaveFlyout();
            if (this._strip is not null) this._strip.PropertyChanged -= this.OnStripChanged;
            this._strip = strip;
            if (strip is not null) strip.PropertyChanged += this.OnStripChanged;
        }
        if (strip is null) {
            this.StopWatching();
            this.Content = null;
            this.ContentTemplate = null;
            return;
        }
        if (source!.UsesPerPixelOpacity && strip.HasPanePage) {
            if (this.Content is StackPanel) {
                this.UpdateEnabled();
                return;
            }
            var button = new Button { Content = OpenLabel, Height = 24, Padding = new Thickness(8, 0, 8, 0) };
            AutomationProperties.SetName(button, OpenLabel);
            button.Click += (_, _) => {
                if (this.CanInvoke()) this._strip?.OpenInPane(this.CanInvoke);
            };
            var gear = new Button { Content = "⚙", Width = 24, Height = 24, Margin = new Thickness(0, 0, 4, 0) };
            AutomationProperties.SetName(gear, "Toolbar settings");
            gear.Click += (_, _) => {
                if (gear.IsEnabled && this.CanInvoke()) this._strip?.OpenSettings(gear);
            };
            this.ContentTemplate = null;
            this.Content = new StackPanel { Orientation = Orientation.Horizontal, Children = { gear, button } };
            strip.FlyoutPresentationChanged(true);
            const uint objectStateChange = 0x800A;
            this._stateHook = SetWinEventHook(objectStateChange, objectStateChange, 0, this._onStateChanged,
                (uint)Environment.ProcessId, 0, 0);
            this.UpdateEnabled();
        } else {
            this.LeaveFlyout();
            this.ContentTemplate = (DataTemplate)this.FindResource(FrameTemplateKey);
            this.Content = strip;
        }
    }

    private void OnStripChanged(object? sender, PropertyChangedEventArgs args) {
        if (args.PropertyName == nameof(IRibbonStripPresentation.HasPanePage)) this.Present();
        if (args.PropertyName == nameof(IRibbonStripPresentation.IsEnabled)) this.UpdateEnabled();
    }

    private bool CanInvoke() =>
        this._strip is { } strip && PresentationSource.FromVisual(this) is HwndSource source &&
        FrameChild.EffectiveInputEnabled(strip.IsEnabled, this.IsEnabled,
            FrameChild.NativeInputEnabled(source.Handle, strip.FrameHandle));

    private void UpdateEnabled() {
        if (this.Content is StackPanel actions) actions.IsEnabled = this.CanInvoke();
    }

    private void StopWatching() {
        if (this._stateHook == 0) return;
        _ = UnhookWinEvent(this._stateHook);
        this._stateHook = 0;
    }

    private void LeaveFlyout() {
        this.StopWatching();
        if (this.Content is not StackPanel) return;
        this.Content = null;
        this._strip?.FlyoutPresentationChanged(false);
    }

    private delegate void WinEventProc(nint hook, uint kind, nint window, int objectId, int childId, uint thread, uint time);
    [DllImport("user32.dll")] private static extern nint SetWinEventHook(uint min, uint max, nint module,
        WinEventProc callback, uint process, uint thread, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(nint hook);
}
