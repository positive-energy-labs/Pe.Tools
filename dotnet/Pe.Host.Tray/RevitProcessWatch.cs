using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;

namespace Pe.Host.Tray;

internal static class RevitProcessWatch {
    // Keep the handle open from identity verification to exit. The SDK bridge can disappear
    // long before Windows has an exit code, even on a normal shutdown.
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

    internal static async Task ReportAsync(int pid, long start, CancellationToken stop) {
        try {
            var code = await WaitAsync(pid, start, "Revit", stop).ConfigureAwait(false);
            if (stop.IsCancellationRequested) return;
            var result = code?.ToString(CultureInfo.InvariantCulture) ?? "unobserved";
            Console.WriteLine(FormattableString.Invariant($"revit {pid} {start} {result}"));
        } catch (OperationCanceledException) { }
        catch (IOException) { } // The owning host has gone away.
    }
}
