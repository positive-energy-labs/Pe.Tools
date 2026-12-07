namespace Pe.Shared.HostContracts.Operations;

/// <summary>Cancel one in-flight operation by the request id the caller sent it under.</summary>
public record OpCancelRequest(string RequestId);

public record OpCancelData(bool Cancelled, string RequestId, string Message);
