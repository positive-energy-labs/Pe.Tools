using System.Diagnostics;
using System.Reflection;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.Rhvac;

internal sealed class JetReader : IDisposable {
    private const int LimitSeconds = 60;
    private readonly string _folder;
    private readonly string _script;
    private Process? _process;
    private Task<string>? _errors;
    public JetReader(string folder) {
        _folder = folder; _script = Path.Combine(folder, "ReadJet.ps1");
        using var stream = typeof(JetReader).GetTypeInfo().Assembly.GetManifestResourceStream("Pe.Shared.Rhvac.ReadJet.ps1") ?? throw new InvalidOperationException("Jet reader resource missing.");
        using var output = File.Create(_script); stream.CopyTo(output);
    }
    public JObject Read(byte[] bytes) {
        if (bytes.Length > SnapshotReader.MaxSourceBytes) throw new ArgumentException("Embedded database exceeds 32 MiB.");
        var name = Guid.NewGuid().ToString("N"); var output = Path.Combine(_folder, name + ".json");
        File.WriteAllBytes(Path.Combine(_folder, name + ".mdb"), bytes);
        var reply = Ask(name);
        if (reply == "ok") return JObject.Parse(File.ReadAllText(output));
        var message = "Jet reader failed: " + File.ReadAllText(output);
        throw reply switch {
            "database" => new InvalidDataException(message),
            "driver" => new PlatformNotSupportedException(message),
            _ => new InvalidOperationException(message)
        };
    }
    private string Ask(string name) {
        var process = _process ??= Start();
        try {
            process.StandardInput.WriteLine(name); process.StandardInput.Flush();
            var reply = process.StandardOutput.ReadLineAsync();
            if (!reply.Wait(TimeSpan.FromSeconds(LimitSeconds))) throw new TimeoutException("32-bit Jet reader timed out after " + LimitSeconds + " seconds on one database.");
            if (reply.Result is { } text) return text;
            process.WaitForExit(); throw new InvalidOperationException("Jet reader stopped with exit code " + process.ExitCode + ": " + _errors!.GetAwaiter().GetResult());
        } catch { Dispose(); throw; }
    }
    private Process Start() {
        var executable = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "SysWOW64", "WindowsPowerShell", "v1.0", "powershell.exe");
        if (!File.Exists(executable)) throw new PlatformNotSupportedException("32-bit Windows PowerShell and the Jet ODBC driver are required.");
        var start = new ProcessStartInfo(executable, "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + _script + "\"") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardError = true, RedirectStandardOutput = true };
        var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start Jet reader.");
        _errors = process.StandardError.ReadToEndAsync();
        return process;
    }
    public void Dispose() {
        if (_process is not { } process) return;
        _process = null;
        if (!process.HasExited) process.Kill();
        process.WaitForExit(); process.Dispose();
    }
}
