using System.ComponentModel;
namespace Pe.Shared.HostContracts.Operations;

[Description("Cancel one in-flight operation by the request id the caller sent it under.")]
public record OpCancelRequest(string RequestId);

public record OpCancelData(bool Cancelled, string RequestId, string Message);
