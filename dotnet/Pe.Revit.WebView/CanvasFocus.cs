using System.Runtime.InteropServices;
using System.Text;

namespace Pe.Revit.WebView;

public sealed class CanvasFocus {
    private nint _revitWindow;
    private nint _drawingWindow;
    private nint _lastCandidate;

    public void ObserveDrawingWindow(nint revitWindow) {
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

    public void ClearDrawingWindow() => this._lastCandidate = this._drawingWindow = 0;

    public static bool IsForeground(nint revitWindow) =>
        revitWindow != 0 && GetForegroundWindow() == revitWindow;

    public static nint CaptureOrigin() => GetFocus();

    // Whether the foreground thread's keyboard focus is inside `webViewWindow`. The WebView's focused window belongs to
    // the browser process, so ask the foreground thread rather than this one.
    public static bool HoldsKeyboard(nint webViewWindow) {
        var info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() };
        return webViewWindow != 0 && GetGUIThreadInfo(0, ref info) &&
            (info.Focus == webViewWindow || IsChild(webViewWindow, info.Focus));
    }

    public void Restore(nint webViewWindow) {
        if (HoldsKeyboard(webViewWindow)) this.Restore();
    }

    public void Restore() {
        if (IsForeground(this._revitWindow) && IsChild(this._revitWindow, this._drawingWindow) &&
            IsWindowVisible(this._drawingWindow)) Focus(this._drawingWindow);
    }

    public static void Focus(nint window) => _ = SetFocus(window);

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
    internal static extern bool IsChild(nint parent, nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool IsWindowVisible(nint window);
}
