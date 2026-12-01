using Autodesk.Windows;
using System.ComponentModel;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;

namespace Pe.App.Toolbar;

internal interface IRibbonStripPresentation : INotifyPropertyChanged {
    bool HasPanePage { get; }
    void OpenInPane();
}

// The AdWindows flyout is a per-pixel WPF popup. Its Page affordance must participate in the popup's WPF
// composition and automation tree. The frame still uses AdWindows' own RibbonHwnd template.
internal sealed class RibbonStripPresenter : ContentControl {
    private const string OpenLabel = "Open in pane";
    private static readonly DataTemplateKey FrameTemplateKey = new(typeof(RibbonHwnd));
    private IRibbonStripPresentation? _strip;

    public RibbonStripPresenter() {
        this.DataContextChanged += (_, _) => this.Present();
        PresentationSource.AddSourceChangedHandler(this, (_, _) => this.Present());
    }

    internal static DataTemplate Template(Type itemType) => new(itemType) {
        VisualTree = new FrameworkElementFactory(typeof(RibbonStripPresenter))
    };

    private void Present() {
        var source = PresentationSource.FromVisual(this) as HwndSource;
        var strip = source is null ? null : this.DataContext as IRibbonStripPresentation;
        if (this._strip != strip) {
            if (this._strip is not null) this._strip.PropertyChanged -= this.OnStripChanged;
            this._strip = strip;
            if (strip is not null) strip.PropertyChanged += this.OnStripChanged;
        }
        if (strip is null) {
            this.Content = null;
            this.ContentTemplate = null;
            return;
        }
        if (source!.UsesPerPixelOpacity && strip.HasPanePage) {
            if (this.Content is Button) return;
            var button = new Button { Content = OpenLabel, Height = 24, Padding = new Thickness(8, 0, 8, 0) };
            AutomationProperties.SetName(button, OpenLabel);
            button.Click += (_, _) => this._strip?.OpenInPane();
            this.ContentTemplate = null;
            this.Content = button;
        } else {
            this.ContentTemplate = (DataTemplate)this.FindResource(FrameTemplateKey);
            this.Content = strip;
        }
    }

    private void OnStripChanged(object? sender, PropertyChangedEventArgs args) {
        if (args.PropertyName == nameof(IRibbonStripPresentation.HasPanePage)) this.Present();
    }
}
