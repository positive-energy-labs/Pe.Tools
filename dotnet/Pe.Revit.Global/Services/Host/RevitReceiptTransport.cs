namespace Pe.Revit.Global.Services.Host;

/// <summary>Request-scoped correlation for native diagnostics.</summary>
public static class RevitReceiptTransport {
    private static readonly AsyncLocal<string?> Request = new();

    public static string? CurrentRequestId => Request.Value;

    internal static IDisposable EnterRequest(string requestId) {
        var previous = Request.Value;
        Request.Value = requestId;
        return new RequestScope(previous);
    }

    private sealed class RequestScope(string? previous) : IDisposable {
        public void Dispose() => Request.Value = previous;
    }
}
