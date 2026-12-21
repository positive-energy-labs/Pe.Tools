using NUnit.Framework;

internal static class PrivateFixtures
{
    public static string Root =>
        Environment.GetEnvironmentVariable("PE_PRIVATE_FIXTURES")
        ?? Path.Combine(RepoRoot(), ".private", "fixtures");

    public static string Dir(string relative)
    {
        var path = Path.Combine(Root, relative.Replace('/', Path.DirectorySeparatorChar));
        if (!Directory.Exists(path))
            Assert.Ignore($"private fixture '{relative}' is absent at {path}; see .private/README.md");
        return path;
    }

    internal static string RepoRoot([System.Runtime.CompilerServices.CallerFilePath] string sourcePath = "")
    {
        foreach (var anchor in new[] {
            Path.GetDirectoryName(typeof(PrivateFixtures).Assembly.Location),
            Directory.GetCurrentDirectory(),
            Path.GetDirectoryName(sourcePath),
        })
        {
            var dir = string.IsNullOrWhiteSpace(anchor) ? null : new DirectoryInfo(anchor);
            while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Pe.Tools.slnx")))
                dir = dir.Parent;
            if (dir is not null) return dir.FullName;
        }
        throw new InvalidOperationException("Pe.Tools.slnx not found above the test assembly, cwd, or source path.");
    }
}
