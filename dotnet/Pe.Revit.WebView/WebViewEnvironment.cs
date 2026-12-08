using Microsoft.Web.WebView2.Core;

namespace Pe.Revit.WebView;

/// <summary>One browser environment and profile for all embedded surfaces on Revit's UI thread.</summary>
public sealed class WebViewEnvironment {
    private static Lazy<Task<CoreWebView2Environment>>? _shared;

    public WebViewEnvironment(string userDataFolder) =>
        _shared ??= new(() => CoreWebView2Environment.CreateAsync(userDataFolder: userDataFolder));

    public async Task InitializeAsync(HostedPageControl view) {
        var environment = await _shared!.Value;
        if (!view.Released) await view.EnsureCoreWebView2Async(environment);
    }

    internal async Task<CoreWebView2Controller> AttachAsync(nint window) =>
        await (await _shared!.Value).CreateCoreWebView2ControllerAsync(window);
}
