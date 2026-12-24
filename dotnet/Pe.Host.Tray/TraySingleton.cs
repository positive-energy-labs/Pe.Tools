using System.IO.Pipes;
using System.Text;
using System.Text.Json;
#if NETFRAMEWORK
using System.Security.AccessControl;
using System.Security.Principal;
#endif

namespace Pe.Host.Tray;

internal sealed class TraySingleton : IDisposable {
    private readonly Mutex _mutex;
    private readonly string _name;
    private readonly CancellationTokenSource _stop = new();
    public bool IsOwner { get; }

    private static string Name(TrayLaunch launch) =>
        "PeTools.Tray." + launch.ProfileKey + "." + launch.ParentPid + "." + launch.ParentStart.UtcTicks;

    public TraySingleton(TrayLaunch launch) {
        _name = Name(launch);
        _mutex = new Mutex(false, "Local\\" + _name);
        try { IsOwner = _mutex.WaitOne(0); } catch (AbandonedMutexException) { IsOwner = true; }
    }

    public static async Task<bool> RequestShowAsync(TrayLaunch launch, string? route) {
        using var client = new NamedPipeClientStream(".", Name(launch), PipeDirection.InOut, PipeOptions.Asynchronous);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        try {
            await client.ConnectAsync(timeout.Token);
            using var writer = new StreamWriter(client, new UTF8Encoding(false), 1024, leaveOpen: true) { AutoFlush = true };
            using var reader = new StreamReader(client, Encoding.UTF8, true, 1024, leaveOpen: true);
            await writer.WriteLineAsync(JsonSerializer.Serialize(route));
            return await ReadLineAsync(reader, timeout.Token) == "shown";
        } catch (Exception error) when (error is IOException or OperationCanceledException) { return false; }
    }

    public async Task ListenAsync(Action<string?> show) {
        while (!_stop.IsCancellationRequested) {
            try {
                using var pipe = CreateServer(_name);
                await pipe.WaitForConnectionAsync(_stop.Token);
                using var reader = new StreamReader(pipe, Encoding.UTF8, true, 1024, leaveOpen: true);
                using var writer = new StreamWriter(pipe, new UTF8Encoding(false), 1024, leaveOpen: true) { AutoFlush = true };
                using var request = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
                request.CancelAfter(TimeSpan.FromSeconds(3));
                var value = await ReadLineAsync(reader, request.Token);
                var route = JsonSerializer.Deserialize<string?>(value ?? "");
                if (route is not null && !TrayLaunch.IsCanonicalRoute(route)) continue;
                show(route);
                await writer.WriteLineAsync("shown");
            } catch (Exception error) when (error is IOException or OperationCanceledException or JsonException) { }
        }
    }

    private static NamedPipeServerStream CreateServer(string name) {
#if NETFRAMEWORK
        using var identity = WindowsIdentity.GetCurrent();
        var security = new PipeSecurity();
        security.AddAccessRule(new PipeAccessRule(identity.User!, PipeAccessRights.FullControl, AccessControlType.Allow));
        return new(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 0, 0, security);
#else
        return new(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
#endif
    }

    private static async Task<string?> ReadLineAsync(StreamReader reader, CancellationToken stop) {
        var line = reader.ReadLineAsync();
        if (await Task.WhenAny(line, Task.Delay(Timeout.Infinite, stop)) != line) throw new OperationCanceledException(stop);
        return await line;
    }

    public void Dispose() {
        _stop.Cancel();
        if (IsOwner) _mutex.ReleaseMutex();
        _mutex.Dispose();
    }
}
