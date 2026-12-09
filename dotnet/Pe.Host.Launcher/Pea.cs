using System.IO;
using System.Linq;

namespace Pe.Launcher;

internal static class Pea {
    private static int Main(string[] args) => Launcher.Run(() => {
        using var child = Launcher.Start(Launcher.Command(Launcher.Node,
            new[] { Path.Combine(Launcher.AppDirectory, "main.mjs") }.Concat(args).ToArray()));
        return Launcher.WaitForExit(child);
    });
}
