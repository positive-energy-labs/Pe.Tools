using Autodesk.Internal.InfoCenter;
using Autodesk.Windows;
using Pe.Shared.StorageRuntime;
using Serilog.Events;
using System.Windows;

namespace Pe.App.Shell;

public static class CommandBalloon {
    public static void Show(LogEventLevel level, string message) {
        var text = $"{level}: {message.Trim()}";
        StorageClient.Default.Global().Log().Append(text);
        var item = new ResultItem { Title = "█ " + text, Category = "Pe.Tools (Click to copy)" };
        item.ResultClicked += (_, _) => Clipboard.SetText(item.Title);
        ComponentManager.InfoCenterPaletteManager.ShowBalloon(item);
    }
}
