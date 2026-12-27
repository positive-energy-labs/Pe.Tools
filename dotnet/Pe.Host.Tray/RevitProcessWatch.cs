using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;

namespace Pe.Host.Tray;

internal static class RevitProcessWatch {
    internal static async Task<int?> WaitAsync(int pid, long start, string name, CancellationToken stop) {
        try {
            using var process = Process.GetProcessById(pid);
            _ = process.Handle;
            if (new DateTimeOffset(process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() != start ||
                !string.Equals(process.ProcessName, name, StringComparison.OrdinalIgnoreCase))
                return null;
            await process.WaitForExitAsync(stop).ConfigureAwait(false);
            return process.ExitCode;
        } catch (Exception error) when (error is ArgumentException or InvalidOperationException or Win32Exception) {
            return null;
        }
    }

    internal static async Task WaitForExitAsync(this Process process, CancellationToken stop) {
        var exited = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        process.Exited += (_, _) => exited.TrySetResult(true);
        process.EnableRaisingEvents = true;
        if (process.HasExited) return;
        using var cancel = stop.Register(() => exited.TrySetCanceled(stop));
        await exited.Task.ConfigureAwait(false);
    }

    internal static async Task ReportAsync(int pid, long start, CancellationToken stop) {
        try {
            var code = await WaitAsync(pid, start, "Revit", stop).ConfigureAwait(false);
            if (stop.IsCancellationRequested) return;
            var result = code?.ToString(CultureInfo.InvariantCulture) ?? "unobserved";
            Console.WriteLine(FormattableString.Invariant($"revit {pid} {start} {result}"));
        } catch (OperationCanceledException) { }
        catch (IOException) { }
    }
}
