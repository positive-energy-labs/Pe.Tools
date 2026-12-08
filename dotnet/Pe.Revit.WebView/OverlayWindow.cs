using System.ComponentModel;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;

namespace Pe.Revit.WebView;

internal static class OverlayWindow {
    private const uint Child = 0x40000000;
    private const uint ClipSiblings = 0x04000000;
    private const uint ClipChildren = 0x02000000;
    private const uint NoActivate = 0x0010;

    internal static nint Create(nint parent) {
        var window = CreateWindowEx(0, "STATIC", null, Child | ClipSiblings | ClipChildren, 0, 0, 1, 1, parent, 0, 0, 0);
        return window != 0 ? window : throw new Win32Exception();
    }

    internal static Size Resize(nint parent, nint window, RectangleF boundsInDips) {
        const float defaultDpi = 96;
        var scale = GetDpiForWindow(parent) / defaultDpi;
        var bounds = Rectangle.FromLTRB((int)MathF.Round(boundsInDips.Left * scale), (int)MathF.Round(boundsInDips.Top * scale),
            (int)MathF.Round(boundsInDips.Right * scale), (int)MathF.Round(boundsInDips.Bottom * scale));
        if (!SetWindowPos(window, 0, bounds.X, bounds.Y, bounds.Width, bounds.Height, NoActivate))
            throw new Win32Exception();
        return bounds.Size;
    }

    internal static uint OwnerThread(nint window) => GetWindowThreadProcessId(window, out _);
    internal static uint CurrentThread() => GetCurrentThreadId();
    internal static bool IsForeground(nint window) => GetForegroundWindow() == window;
    internal static bool HasFocus(nint window) {
        var focus = KeyboardFocus();
        return focus == window || IsChild(window, focus);
    }

    internal static nint KeyboardFocus() {
        // A focused WebView child can belong to the browser process. Read the foreground input queue.
        var info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() };
        return GetGUIThreadInfo(0, ref info) ? info.Focus : 0;
    }

    internal static bool IsDrawingView(nint parent, nint candidate) {
        if (!IsChild(parent, candidate) || !IsWindowVisible(candidate) || !IsWindowEnabled(candidate)) return false;
        var name = new StringBuilder(64);
        return GetClassName(candidate, name, name.Capacity) != 0 &&
               name.ToString().StartsWith("AfxFrameOrView", StringComparison.Ordinal);
    }

    internal static void Focus(nint window) => _ = SetFocus(window);
    internal static void Show(nint window) => _ = ShowWindow(window, 4); // SW_SHOWNOACTIVATE
    internal static void Hide(nint window) => _ = ShowWindow(window, 0); // SW_HIDE
    internal static void Destroy(nint window) => _ = DestroyWindow(window);

    [StructLayout(LayoutKind.Sequential)]
    private struct GuiThreadInfo {
        public int Size, Flags;
        public nint Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        public int CaretLeft, CaretTop, CaretRight, CaretBottom;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern nint CreateWindowEx(uint exStyle, string className, string? name, uint style,
        int x, int y, int width, int height, nint parent, nint menu, nint instance, nint parameter);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint window, out uint process);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(nint window);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(nint window, StringBuilder name, int capacity);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsChild(nint parent, nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowEnabled(nint window);

    [DllImport("user32.dll")]
    private static extern nint SetFocus(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindow(nint window, int command);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyWindow(nint window);
}
