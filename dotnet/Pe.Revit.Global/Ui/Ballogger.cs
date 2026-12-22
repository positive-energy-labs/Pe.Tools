using Autodesk.Internal.InfoCenter;
using Autodesk.Windows;
using Pe.Shared.StorageRuntime;
using Serilog.Events;
using System.Windows;

namespace Pe.Revit.Global.Ui;

public class Ballogger {
    private const string FmtNormal = "{0}: {1}";
    private const string FmtMethod = "{0} ({1}): {2}";
    private const string FmtErrorTrace = "{0} ({1}): {2}\n{3}";
    private const string StrNoMethod = "No Method Found";
    private readonly List<string> _messages = [];

    public void Clear() => this._messages.Clear();

    public Ballogger Add(LogEventLevel log, StackFrame? sf, string message) {
        if (string.IsNullOrWhiteSpace(message)) return this;
        if (sf is null)
            this._messages.Add(string.Format(FmtNormal, log, message.Trim()));
        else {
            var method = sf.GetMethod()?.Name ?? StrNoMethod;
            this._messages.Add(string.Format(FmtMethod, log, method, message.Trim()));
        }

        return this;
    }

    public Ballogger Add(LogEventLevel log, StackFrame sf, Exception ex, bool trace = false) {
        var method = sf.GetMethod()?.Name ?? StrNoMethod;
        var exDemystified = ex.ToStringDemystified();
        this._messages.Add(trace
            ? string.Format(FmtMethod, log, method, exDemystified)
            : string.Format(FmtMethod, log, method, ex.Message));
        return this;
    }


    public Ballogger AddDebug(LogEventLevel log, StackFrame sf, string message) {
        var method = sf.GetMethod()?.Name ?? StrNoMethod;
        var prefix = "DEBUG " + log;
        if (!string.IsNullOrWhiteSpace(message))
            this._messages.Add(string.Format(FmtMethod, prefix, method, message.Trim()));
        return this;
    }

    public Ballogger AddDebug(LogEventLevel log, StackFrame sf, Exception ex, bool trace = false) {
        var method = sf.GetMethod()?.Name ?? StrNoMethod;
        var prefix = "DEBUG " + log;
        this._messages.Add(trace
            ? string.Format(FmtMethod, prefix, method, ex.ToStringDemystified())
            : string.Format(FmtMethod, prefix, method, ex.Message));
        return this;
    }

    public void Show(
        string? title = null
    ) {
        var combinedMessage = new StringBuilder();
        if (this._messages.Count == 0) _ = this.Add(LogEventLevel.Warning, null, "No messages to display");

        foreach (var message in this._messages) {
            StorageClient.Default.Global().Log().Append(message);
#if RELEASE
            if (message.StartsWith("DEBUG")) continue;
#endif
            _ = combinedMessage.AppendLine("\u2588 " + message);
        }

        ShowSingle(() => Clipboard.SetText(combinedMessage.ToString().Trim()), "Click to copy",
            combinedMessage.ToString(), title);
        this.Clear();
    }

    public void Show(
        Action clickHandler,
        string clickDescription,
        string? title = null
    ) {
        var combinedMessage = new StringBuilder();
        _ = combinedMessage.AppendLine(new string('-', 35));
        if (this._messages.Count == 0) _ = this.Add(LogEventLevel.Warning, null, "No messages to display");

        foreach (var message in this._messages) {
            StorageClient.Default.Global().Log().Append(message);
#if RELEASE
            if (message.StartsWith("DEBUG")) continue;
#endif
            _ = combinedMessage.AppendLine("\u2588 " + message);
        }

        ShowSingle(clickHandler, clickDescription, combinedMessage.ToString(), title);
        this.Clear();
    }

    private static void ShowSingle(
        Action clickHandler,
        string clickDescription,
        string text,
        string? title = null
    ) {
        if (text == null)
            return;
        if (title == null)
            title = Assembly.GetExecutingAssembly().GetName().Name;
#pragma warning disable CA1416
        var ri = new ResultItem {
            Title = text.Trim(), Category = title + (clickDescription != "" ? " (" + clickDescription + ")" : null)
        };
        ri.ResultClicked += (_, _) => clickHandler();

        ComponentManager.InfoCenterPaletteManager.ShowBalloon(ri);
#pragma warning restore CA1416
    }
}