using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Serilog;
using System.Runtime.InteropServices;
using System.Windows.Input;
using System.Windows.Interop;

namespace Pe.App.Toolbar;

internal sealed class StripPageFocus {
    private nint _revitWindow;
    private nint _drawingWindow;

    // The caller supplies the active drawing HWND. Passing zero clears it on a view change.
    internal void RememberDrawingWindow(nint revitWindow, nint drawingWindow) {
        this._revitWindow = revitWindow;
        this._drawingWindow = IsChild(revitWindow, drawingWindow) ? drawingWindow : 0;
    }

    internal void OnWebMessageReceived(
        ToolbarPageView page, nint stripWindow, CoreWebView2WebMessageReceivedEventArgs args
    ) {
        if (!page.IsCurrentPage(args.Source) || !IsFocusReturn(args.WebMessageAsJson)) return;
        var focused = GetFocus();
        if (GetForegroundWindow() == this._revitWindow &&
            (focused == stripWindow || IsChild(stripWindow, focused)) &&
            IsChild(this._revitWindow, this._drawingWindow) && IsWindowVisible(this._drawingWindow))
            _ = SetFocus(this._drawingWindow);
    }

    internal static async Task<bool> FocusPageAsync(ToolbarPageView page, nint stripWindow) {
        if (page.CoreWebView2 is not { } core || !page.IsCurrentPage(core.Source)) return false;
        try {
            _ = SetFocus(stripWindow);
            // WebView2 implements the WPF keyboard sink by moving focus into its controller.
            if (!((IKeyboardInputSink)page).TabInto(new TraversalRequest(FocusNavigationDirection.First)))
                return false;
            var focused = await core.ExecuteScriptAsync("""
                (() => {
                    const target = document.querySelector('[data-pe-focus]') ?? document.body;
                    if (!target) return false;
                    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1;
                    target.focus();
                    return document.hasFocus() && document.activeElement === target;
                })()
                """);
            return focused == "true";
        } catch (Exception error) {
            Log.Debug(error, "Could not move focus to the Revit toolbar Page");
            return false;
        }
    }

    private static bool IsFocusReturn(string json) {
        try {
            return JToken.Parse(json) is JObject message &&
                message["kind"] is JValue { Type: JTokenType.String, Value: "pe.focus-return" };
        } catch (JsonReaderException) {
            return false;
        }
    }

    [DllImport("user32.dll")]
    private static extern nint GetFocus();

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern nint SetFocus(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsChild(nint parent, nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint window);
}
