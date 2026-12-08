using Pe.Revit.ServiceClient;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;

namespace Pe.Revit.Tests;

[TestFixture]
[NonParallelizable]
public sealed class HostEndpointBoundaryTests {
    [TearDown]
    public void ClearStartup() => HostEndpoint.DevHostStartup = null;

    [Test]
    public async Task Local_startup_waits_for_readiness_then_continues_receipt_validation() {
        var runtime = ProductRuntimeLayout.For(ProductLane.Dev, Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N")), null);
        var startup = new HostStartupReadiness(runtime, Pe.App.Host.TsHostLauncher.DevStartupTimeout);
        HostEndpoint.DevHostStartup = startup;
        var entered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var caller = Task.Run(() => {
            entered.SetResult(true);
            Assert.That(() => HostEndpoint.ResolveHostBaseUrl(runtime, null, null),
                Throws.InvalidOperationException.With.Message.Contains("No running"));
        });
        await entered.Task;
        Assert.That(caller.IsCompleted, Is.False);
        startup.Succeed();
        await caller;
    }

    [Test]
    public async Task Local_startup_failure_reaches_waiter_as_typed_failure() {
        var runtime = ProductRuntimeLayout.For(ProductLane.Dev, Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N")), null);
        var startup = new HostStartupReadiness(runtime, Pe.App.Host.TsHostLauncher.DevStartupTimeout);
        HostEndpoint.DevHostStartup = startup;
        var entered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var caller = Task.Run(() => {
            entered.SetResult(true);
            Assert.That(() => HostEndpoint.ResolveHostBaseUrl(runtime, null, null),
                Throws.TypeOf<HostStartupException>().With.Message.EqualTo("launch refused"));
        });
        await entered.Task;
        startup.Fail("launch refused");
        await caller;
    }

    [Test]
    public void Installed_resolution_does_not_wait_for_dev_supervisor() {
        var runtime = ProductRuntimeLayout.For(ProductLane.Installed, @"C:\copied-install", null);
        HostEndpoint.DevHostStartup = new HostStartupReadiness(runtime, Pe.App.Host.TsHostLauncher.DevStartupTimeout);
        Assert.That(() => HostEndpoint.ResolveHostBaseUrl(runtime, null, null),
            Throws.InvalidOperationException.With.Message.Contains("canonical installation owner"));
    }

    [Test]
    public void Missing_checkout_receipt_never_uses_default_or_explicit_host() {
        var runtime = ProductRuntimeLayout.For(ProductLane.Dev, Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N")), null);
        foreach (var target in new string?[] { null, "http://127.0.0.1:5180" })
            Assert.That(() => HostEndpoint.ResolveHostBaseUrl(runtime, null, target),
                Throws.InvalidOperationException.With.Message.Contains("No running"));
    }

    [Test]
    public async Task Verified_host_is_memoized_per_receipt_and_reprobes_on_restart_or_removal() {
        var checkout = Path.Combine(Path.GetTempPath(), "pe-host-cache-" + Guid.NewGuid().ToString("N"));
        var runtime = ProductRuntimeLayout.For(ProductLane.Dev, checkout, null);
        var serviceName = HostEndpoint.ResolveServiceName(runtime);
        var serviceFile = PeServiceDiscovery.ServiceFilePath(runtime.RootPath, serviceName);
        Directory.CreateDirectory(Path.GetDirectoryName(serviceFile)!);

        using var process = Process.GetCurrentProcess();
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        using var firstListener = new TcpListener(IPAddress.Loopback, 0);
        using var secondListener = new TcpListener(IPAddress.Loopback, 0);
        firstListener.Start();
        secondListener.Start();
        var firstPort = ((IPEndPoint)firstListener.LocalEndpoint).Port;
        var secondPort = ((IPEndPoint)secondListener.LocalEndpoint).Port;
        var firstProbes = 0;
        var secondProbes = 0;

        var serveFirst = ServeStatusAsync(firstListener, () => Interlocked.Increment(ref firstProbes), serviceName, runtime.OwnerRoot, process.Id, stop.Token);
        var serveSecond = ServeStatusAsync(secondListener, () => Interlocked.Increment(ref secondProbes), serviceName, runtime.OwnerRoot, process.Id, stop.Token);
        try {
            WriteReceipt(serviceFile, "host-incarnation-1", firstPort, runtime.OwnerRoot, process);

            Assert.That(HostEndpoint.ResolveHostBaseUrl(runtime, null, null), Is.EqualTo($"http://127.0.0.1:{firstPort}"));
            Assert.That(HostEndpoint.ResolveHostBaseUrl(runtime, null, null), Is.EqualTo($"http://127.0.0.1:{firstPort}"));
            Assert.That(HostEndpoint.ResolveHostBaseUrl(runtime, null, null), Is.EqualTo($"http://127.0.0.1:{firstPort}"));
            Assert.That(Volatile.Read(ref firstProbes), Is.EqualTo(1), "Repeated calls for the same receipt must reuse the verified host without re-probing /host/status.");

            Assert.That(() => HostEndpoint.ResolveHostBaseUrl(runtime, null, "http://127.0.0.1:1"),
                Throws.InvalidOperationException.With.Message.Contains("Host override"));
            Assert.That(Volatile.Read(ref firstProbes), Is.EqualTo(1));

            // Simulate host restart with a new instanceId and port.
            WriteReceipt(serviceFile, "host-incarnation-2", secondPort, runtime.OwnerRoot, process);
            Assert.That(HostEndpoint.ResolveHostBaseUrl(runtime, null, null), Is.EqualTo($"http://127.0.0.1:{secondPort}"));
            Assert.That(HostEndpoint.ResolveHostBaseUrl(runtime, null, null), Is.EqualTo($"http://127.0.0.1:{secondPort}"));
            Assert.That(Volatile.Read(ref secondProbes), Is.EqualTo(1), "Restarted host must be probed once and then cached.");

            // Simulate host shutdown (receipt removed).
            File.Delete(serviceFile);
            Assert.That(() => HostEndpoint.ResolveHostBaseUrl(runtime, null, null),
                Throws.InvalidOperationException.With.Message.Contains("No running"));
        } finally {
            stop.Cancel();
            try { await Task.WhenAll(serveFirst, serveSecond); } catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
            if (Directory.Exists(runtime.RootPath)) Directory.Delete(runtime.RootPath, true);
        }
    }

    [Test]
    public async Task Failed_status_probe_is_never_cached_and_recovers_on_next_call() {
        var checkout = Path.Combine(Path.GetTempPath(), "pe-host-fail-" + Guid.NewGuid().ToString("N"));
        var runtime = ProductRuntimeLayout.For(ProductLane.Dev, checkout, null);
        var serviceName = HostEndpoint.ResolveServiceName(runtime);
        var serviceFile = PeServiceDiscovery.ServiceFilePath(runtime.RootPath, serviceName);
        Directory.CreateDirectory(Path.GetDirectoryName(serviceFile)!);

        using var process = Process.GetCurrentProcess();
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var probes = 0;

        var serve = ServeStatusAsync(listener, () => Interlocked.Increment(ref probes), serviceName, runtime.OwnerRoot, process.Id, stop.Token, failFirst: true);
        try {
            WriteReceipt(serviceFile, "host-retry-1", port, runtime.OwnerRoot, process);

            Assert.That(() => HostEndpoint.ResolveHostBaseUrl(runtime, null, null), Throws.TypeOf<HttpRequestException>());
            Assert.That(HostEndpoint.ResolveHostBaseUrl(runtime, null, null), Is.EqualTo($"http://127.0.0.1:{port}"));
            Assert.That(HostEndpoint.ResolveHostBaseUrl(runtime, null, null), Is.EqualTo($"http://127.0.0.1:{port}"));
            Assert.That(Volatile.Read(ref probes), Is.EqualTo(2), "Failed probe must retry once, then cache the healthy result.");
        } finally {
            stop.Cancel();
            try { await serve; } catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
            if (Directory.Exists(runtime.RootPath)) Directory.Delete(runtime.RootPath, true);
        }
    }

    private static void WriteReceipt(string serviceFile, string instanceId, int port, string sourceRoot, Process process) =>
        File.WriteAllText(serviceFile, JsonSerializer.Serialize(new {
            schemaVersion = 3,
            instanceId,
            processStartUtc = process.StartTime.ToUniversalTime().ToString("O"),
            sourceRoot,
            lane = "dev",
            port,
            pid = process.Id
        }));

    private static async Task ServeStatusAsync(
        TcpListener listener,
        Func<int> recordProbe,
        string serviceName,
        string sourceRoot,
        int pid,
        CancellationToken ct,
        bool failFirst = false) {
        while (!ct.IsCancellationRequested) {
            using var client = await listener.AcceptTcpClientAsync(ct);
            var count = recordProbe();
            using var stream = client.GetStream();
            using var reader = new StreamReader(stream);
            while (await reader.ReadLineAsync(ct) is { Length: > 0 }) { }
            if (failFirst && count == 1) {
                var header = Encoding.ASCII.GetBytes("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                await stream.WriteAsync(header, ct);
                continue;
            }
            var body = JsonSerializer.SerializeToUtf8Bytes(new {
                lane = "dev", serviceName, processId = pid, sourceRoot
            });
            var ok = Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n");
            await stream.WriteAsync(ok, ct);
            await stream.WriteAsync(body, ct);
        }
    }
}
