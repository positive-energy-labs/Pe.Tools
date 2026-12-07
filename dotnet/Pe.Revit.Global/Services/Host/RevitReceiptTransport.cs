using Pe.Revit.Takeoff;

namespace Pe.Revit.Global.Services.Host;

/// <summary>Request-scoped correlation for native diagnostics and progress hooks.</summary>
public static class RevitReceiptTransport {
    private static readonly AsyncLocal<string?> Request = new();

    public static string? CurrentRequestId => Request.Value;

    public static Task<bool> ForwardAsync(string payloadJson, CancellationToken cancellationToken) =>
        Task.FromResult(false);

    internal static Task ReportRoomsProgressAsync(RoomsPartitionProgress progress) =>
        Task.CompletedTask;

    internal static IDisposable EnterRequest(string requestId) {
        var previous = Request.Value;
        Request.Value = requestId;
        return new RequestScope(previous);
    }

    private sealed class RequestScope(string? previous) : IDisposable {
        public void Dispose() => Request.Value = previous;
    }
}
