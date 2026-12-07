using System.Diagnostics;

namespace Pe.Shared.HostContracts.Bridge;

public sealed record BridgeInFlightRequest(string RequestId, string State, long StartedAtUnixMs);

public sealed record BridgeInFlightSnapshot(
    int ProcessId,
    long ProcessStartUtcUnixMs,
    List<BridgeInFlightRequest> Requests
);

/// <summary>Process-owned in-flight tracking until an operation completes or publishes its late settlement.</summary>
public sealed class BridgeRequestEvidence {
    private readonly object _gate = new();
    private readonly Dictionary<string, BridgeInFlightRequest> _running = new(StringComparer.Ordinal);
    public int ProcessId { get; }
    public long ProcessStartUtcUnixMs { get; }

    public BridgeRequestEvidence() {
        // Capture both identity components from the same process handle, never from separate providers.
        using var process = Process.GetCurrentProcess();
        ProcessId = process.Id;
        ProcessStartUtcUnixMs = new DateTimeOffset(process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds();
    }

    public void Begin(string requestId) {
        lock (_gate)
            _running.Add(requestId, new(requestId, "Running", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
    }

    public void Uncertain(string requestId, string state) {
        lock (_gate)
            _running[requestId] = _running[requestId] with { State = state };
    }

    public void Forget(string requestId) {
        lock (_gate) _running.Remove(requestId);
    }

    public BridgeInFlightSnapshot Snapshot() {
        lock (_gate)
            return new(ProcessId, ProcessStartUtcUnixMs, _running.Values.ToList());
    }
}
