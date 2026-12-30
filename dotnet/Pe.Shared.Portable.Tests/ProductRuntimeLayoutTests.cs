using Pe.Shared.Product;

namespace Pe.Shared.Portable.Tests;

public sealed class ProductRuntimeLayoutTests {
    [Test]
    public void EveryProductFolderIsOneAnUninstallKeeps() {
        var layout = new ProductRuntimeLayout(ProductLane.Installed, Path.GetTempPath(), Path.GetTempPath());
        string[] folders = [layout.ScratchPath, layout.State.RootPath, layout.Logs.RootPath, layout.Cache.RootPath];

        Assert.That(folders.Select(folder => Path.GetRelativePath(layout.RootPath, folder).Split(Path.DirectorySeparatorChar)[0]).Distinct(),
            Is.SubsetOf(new[] { "state", "logs", "cache", "services" }));
    }
}
