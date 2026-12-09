using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.Serialization;
using System.Text.RegularExpressions;

namespace Pe.Launcher;

internal static class Launcher {
    internal static string AppDirectory => AppDomain.CurrentDomain.BaseDirectory;
    internal static string Bin => Path.GetFullPath(Path.Combine(AppDirectory, ".."));
    internal static string Node => Path.Combine(Bin, "runtime", "node.exe");

    internal static ProcessStartInfo Command(string executable, params string[] arguments) => new(executable) {
        UseShellExecute = false,
        Arguments = string.Join(" ", arguments.Select(Quote))
    };

    // Windows CRT argv quoting. Always quote, doubling backslashes before a quote or the end.
    private static string Quote(string argument) => '"' + Regex.Replace(argument, "(\\\\*)(\"|\\z)", match =>
        new string('\\', 2 * match.Groups[1].Length) + (match.Groups[2].Length == 0 ? "" : "\\\"")) + '"';

    internal static int Run(Func<int> launch) {
        try { return launch(); }
        catch (Exception error) when (error is IOException or Win32Exception or InvalidOperationException or SerializationException) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }

    internal static Process Start(ProcessStartInfo command) => Process.Start(command)
        ?? throw new InvalidOperationException($"Could not start {command.FileName}.");

    internal static int WaitForExit(Process child) {
        child.WaitForExit();
        return child.ExitCode;
    }
}
