using System;
using System.IO;
using System.Linq;

namespace Pe.Launcher;

internal static class Pea {
    internal static int Main(string[] args) => Launcher.Run(() => {
        // Explicit CREATE_BREAKAWAY_FROM_JOB launches (e.g. `pea browser launch` keeper when WMI is denied)
        // must outlive the CLI invocation; ordinary child processes still stay bound to the job.
        using var lifetime = new ChildLifetime(allowBreakaway: true);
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
