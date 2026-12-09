using System;
using System.IO;
using System.Linq;

namespace Pe.Launcher;

internal static class Pea {
    internal static int Main(string[] args) => Launcher.Run(() => {
        using var lifetime = new ChildLifetime(allowBreakaway: false);
        using var child = Launcher.Start(Launcher.Command(Launcher.Node,
            new[] { Path.Combine(Launcher.AppDirectory, "main.mjs") }.Concat(args).ToArray()));
        lifetime.Bind(child);
        ConsoleCancelEventHandler ignoreCancel = (_, e) => e.Cancel = true;
        Console.CancelKeyPress += ignoreCancel;
        try {
            return Launcher.WaitForExit(child);
        } finally {
            Console.CancelKeyPress -= ignoreCancel;
        }
    });
}
