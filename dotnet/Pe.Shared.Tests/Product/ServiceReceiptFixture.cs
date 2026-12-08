using System.Diagnostics;
using System.Text.Json;

namespace Pe.Revit.Tests;

internal sealed class ServiceReceiptFixture : IDisposable {
    // A separate process lets the SDK observe the SQLite lock on both Windows and POSIX.
    private const string HoldLock = """
        const { statSync } = require("node:fs");
        const { DatabaseSync } = require("node:sqlite");
        const file = process.argv[1];
        const db = new DatabaseSync(file);
        db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
        const { dev, ino } = statSync(file, { bigint: true });
        console.log(`${BigInt.asUintN(64, dev)}:${BigInt.asUintN(64, ino)}`);
        process.stdin.on("end", () => db.close());
        process.stdin.resume();
        """;

    private readonly Process _owner;
    private readonly string _receiptPath;
    private readonly string _lockIdentity;

    public ServiceReceiptFixture(string receiptPath) {
        _receiptPath = receiptPath;
        var ownership = Path.Combine(Path.GetDirectoryName(receiptPath)!, ".ownership");
        Directory.CreateDirectory(ownership);
        var start = new ProcessStartInfo("node") {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true
        };
        start.ArgumentList.Add("--eval");
        start.ArgumentList.Add(HoldLock);
        start.ArgumentList.Add(Path.Combine(ownership, Path.GetFileNameWithoutExtension(receiptPath) + ".owner.sqlite"));
        _owner = Process.Start(start)!;
        try {
            _lockIdentity = _owner.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult()
                ?? throw new InvalidOperationException("The Node SQLite fixture exited before acquiring its ownership lock.");
        } catch {
            Dispose();
            throw;
        }
    }

    public int Pid => _owner.Id;

    public void Write(string instanceId, int port, string? sourceRoot = null, string? health = null, string? sessionId = null) =>
        File.WriteAllText(_receiptPath, JsonSerializer.Serialize(new {
            schemaVersion = 3,
            lockIdentity = _lockIdentity,
            instanceId,
            processStartUtc = _owner.StartTime.ToUniversalTime().ToString("O"),
            sourceRoot,
            lane = "dev",
            port,
            pid = Pid,
            health,
            sessionId
        }));

    public void Dispose() {
        using (_owner) {
            _owner.StandardInput.Close();
            if (!_owner.WaitForExit(5000)) {
                _owner.Kill(entireProcessTree: true);
                _owner.WaitForExit();
            }
        }
    }
}
