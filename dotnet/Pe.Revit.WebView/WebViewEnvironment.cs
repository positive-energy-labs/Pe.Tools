using Microsoft.Web.WebView2.Core;
using System.IO;

namespace Pe.Revit.WebView;

/// <summary>One browser environment and profile for all embedded surfaces on Revit's UI thread.</summary>
public sealed class WebViewEnvironment {
    private sealed record Profile(string Folder, Lazy<Task<CoreWebView2Environment>> Environment);
    private static readonly object ProfileLock = new();
    private static Profile? _shared;

    public WebViewEnvironment(string userDataFolder) {
        var folder = Path.TrimEndingDirectorySeparator(Path.GetFullPath(userDataFolder));
        lock (ProfileLock) {
            if (_shared is { } shared && !string.Equals(shared.Folder, folder, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("The shared WebView environment already uses a different user data folder.");
            // Avoid Chrome_WidgetWin_0 collision with Revit 2025's built-in CEF 119 (WebView2Feedback#5540).
            var options = new CoreWebView2EnvironmentOptions(additionalBrowserArguments: "--edge-webview-unique-window-class");
            _shared ??= new(folder, new(() => CoreWebView2Environment.CreateAsync(userDataFolder: folder, options: options)));
        }
    }

    public async Task InitializeAsync(HostedPageControl view) {
        var environment = await _shared!.Environment.Value;
        if (!view.Released) await view.EnsureCoreWebView2Async(environment);
    }

    internal async Task<CoreWebView2Controller> AttachAsync(nint window) =>
        await (await _shared!.Environment.Value).CreateCoreWebView2ControllerAsync(window);
}
