using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Text;
using System.Text.RegularExpressions;

namespace Pe.Launcher;

internal static class Launcher {
    internal const uint JobKillOnClose = 0x2000;
    internal const uint JobBreakawayOk = 0x0800;
    internal const uint CreateBreakawayFromJob = 0x01000000;
    internal const uint CreateNoWindow = 0x08000000;
    internal const uint CreateNewProcessGroup = 0x00000200;

    internal static uint JobLimitFlags(bool allowBreakaway) =>
        allowBreakaway ? JobKillOnClose | JobBreakawayOk : JobKillOnClose;

    internal static uint BreakawayCreationFlags =>
        CreateBreakawayFromJob | CreateNoWindow | CreateNewProcessGroup;

    internal static string AppDirectory => AppDomain.CurrentDomain.BaseDirectory;
    internal static string Bin => Path.GetFullPath(Path.Combine(AppDirectory, ".."));
    internal static string Node => Path.Combine(Bin, "runtime", "node.exe");

    internal static ProcessStartInfo Command(string executable, params string[] arguments) => new(executable) {
        UseShellExecute = false,
        Arguments = string.Join(" ", arguments.Select(Quote))
    };

    internal static string BuildCommandLine(string executable, params string[] arguments) =>
        arguments.Length == 0 ? Quote(executable) : Quote(executable) + " " + string.Join(" ", arguments.Select(Quote));

    // Windows CRT argv quoting. Always quote, doubling backslashes before a quote or the end.
    internal static string Quote(string argument) => '"' + Regex.Replace(argument, "(\\\\*)(\"|\\z)", match =>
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

    // Launch an independent child outside this launcher's Job Object while inheriting caller stdio pipes.
    internal static int RunBreakaway(string executable, string[] arguments) {
        var commandLine = new StringBuilder(BuildCommandLine(executable, arguments));
        // CREATE_NO_WINDOW can leave inherited handles open without assigning them
        // to the updater's standard streams. The host needs its handoff response.
        const int StartfUseStdHandles = 0x00000100;
        var startup = new StartupInfo {
            Size = Marshal.SizeOf(typeof(StartupInfo)),
            Flags = StartfUseStdHandles,
            StdInput = GetStdHandle(-10),
            StdOutput = GetStdHandle(-11),
            StdError = GetStdHandle(-12),
        };
        if (!CreateProcessW(null, commandLine, IntPtr.Zero, IntPtr.Zero, true, BreakawayCreationFlags,
            IntPtr.Zero, null, ref startup, out var process))
            throw new Win32Exception();
        try {
            CloseHandle(process.Thread);
            if (WaitForSingleObject(process.Process, 0xFFFFFFFF) != 0) throw new Win32Exception();
            if (!GetExitCodeProcess(process.Process, out var exitCode)) throw new Win32Exception();
            return unchecked((int)exitCode);
        } finally {
            CloseHandle(process.Process);
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo {
        public int Size;
        public string Reserved, Desktop, Title;
        public int X, Y, Width, Height, CharsX, CharsY, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedPointer, StdInput, StdOutput, StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(
        string applicationName, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory,
        ref StartupInfo startupInfo, out ProcessInformation processInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int standardHandle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
