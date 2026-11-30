using Autodesk.Revit.UI;
using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Serilog;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Input;
using System.Windows.Interop;

namespace Pe.App.Toolbar;

internal sealed class StripPageFocus {
    private nint _revitWindow;
    private nint _drawingWindow;
    private nint _lastCandidate;

    internal void ObserveDrawingWindow(UIApplication app) {
        if (app.ActiveUIDocument is null) {
            this.ClearDrawingWindow();
            return;
        }
        var revitWindow = app.MainWindowHandle;
        if (!IsForeground(revitWindow)) return;
        var candidate = GetFocus();
        if (candidate == this._lastCandidate) return;
        this._lastCandidate = candidate;
        if (!IsChild(revitWindow, candidate)) return;
        // Revit routes drawing shortcuts through its MFC view HWND.
        var name = new StringBuilder(64);
        if (GetClassName(candidate, name, name.Capacity) == 0 ||
            !name.ToString().StartsWith("AfxFrameOrView", StringComparison.Ordinal)) return;
        this._revitWindow = revitWindow;
        this._drawingWindow = candidate;
    }

    internal void ClearDrawingWindow() => this._lastCandidate = this._drawingWindow = 0;

    internal static bool IsForeground(nint revitWindow) =>
        revitWindow != 0 && GetForegroundWindow() == revitWindow;

    internal static nint CaptureOrigin() => GetFocus();

    // Whether the foreground thread's keyboard focus is inside `webViewWindow`. The WebView's focused window belongs to
    // the browser process, so ask the foreground thread rather than this one.
    internal static bool HoldsKeyboard(nint webViewWindow) {
        var info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() };
        return webViewWindow != 0 && GetGUIThreadInfo(0, ref info) &&
            (info.Focus == webViewWindow || IsChild(webViewWindow, info.Focus));
    }

    // WPF's WebView2 answers WM_SETFOCUS with a programmatic MoveFocus, which keeps the Page's active element and caret.
    internal static void Keep(nint webViewWindow) => _ = SetFocus(webViewWindow);

    internal void OnWebMessageReceived(
        ToolbarPageView page, nint webViewWindow, CoreWebView2WebMessageReceivedEventArgs args
    ) {
        if (!page.IsCurrentPage(args.Source) ||
            !page.IsCurrentPage(page.CoreWebView2?.Source) || !IsFocusReturn(args.WebMessageAsJson)) return;
        this.Restore(webViewWindow);
    }

    internal void Restore(nint webViewWindow) {
        if (ToolbarFocusRequest.CanRestoreDrawing(IsForeground(this._revitWindow), webViewWindow, GetFocus(), IsChild) &&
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
                    if (!document.hasFocus()) return false;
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

    [StructLayout(LayoutKind.Sequential)]
    private struct GuiThreadInfo {
        public int Size, Flags;
        public nint Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        public int CaretLeft, CaretTop, CaretRight, CaretBottom;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);

    [DllImport("user32.dll")]
    private static extern nint GetFocus();

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(nint window, StringBuilder name, int capacity);

    [DllImport("user32.dll")]
    private static extern nint SetFocus(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsChild(nint parent, nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint window);
}
