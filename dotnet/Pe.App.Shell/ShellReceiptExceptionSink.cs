using Serilog.Core;
using Serilog.Events;
using System.Runtime.CompilerServices;

namespace Pe.App.Shell;

public sealed class ShellReceiptExceptionSink : ILogEventSink {
    [MethodImpl(MethodImplOptions.NoInlining)]
    public void Emit(LogEvent logEvent) {
        if (logEvent.Level >= LogEventLevel.Error && logEvent.Exception != null)
            _ = PeAppShell.ReceiptExceptionSlot.TryInvoke(handler => handler(logEvent));
    }
}
