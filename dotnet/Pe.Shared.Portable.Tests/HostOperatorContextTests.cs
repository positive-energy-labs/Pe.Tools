using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;

namespace Pe.Shared.Portable.Tests;

public sealed class HostOperatorContextTests {
    [Test]
    public void OnlyTheCurrentServicesOperatorFileCanEnablePost() {
        var root = Directory.CreateTempSubdirectory();
        try {
            var runtime = new ProductRuntimeLayout(ProductLane.Dev, root.FullName, root.FullName);
            var service = HostEndpoint.SourceServiceName(root.FullName);
            var directory = Path.Combine(runtime.State.RootPath, "service");
            var path = Path.Combine(directory, $"{service}.context");

            void Missing() => Assert.Throws<InvalidOperationException>(() => NativeHostRequest.OperatorContext(runtime, HttpMethod.Post));
            Missing();
            Assert.That(NativeHostRequest.OperatorContext(runtime, HttpMethod.Get), Is.EqualTo((service, (string?)null)));

            Directory.CreateDirectory(directory);
            File.WriteAllText(Path.Combine(directory, "host.context"), "installed");
            File.WriteAllText(Path.Combine(directory, $"{service}.json"), "not an operator credential");
            Missing();
            File.WriteAllText(path, "  ");
            Missing();
            File.WriteAllText(path, "first\n");
            Assert.That(NativeHostRequest.OperatorContext(runtime, HttpMethod.Get), Is.EqualTo((service, "first")));
            File.WriteAllText(path, "next");
            Assert.That(NativeHostRequest.OperatorContext(runtime, HttpMethod.Post), Is.EqualTo((service, "next")));
            File.Delete(path);
            Missing();

            var installed = runtime with { Lane = ProductLane.Installed };
            Assert.That(NativeHostRequest.OperatorContext(installed, HttpMethod.Post), Is.EqualTo(("host", "installed")));
        } finally {
            root.Delete(recursive: true);
        }
    }
}
