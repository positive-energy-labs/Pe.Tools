
namespace Pe.Shared.ApsAuth;

public sealed record ApsTokenResult(
    string AccessToken,
    DateTime ExpiresAtUtc,
    ApsScopeProfile ScopeProfile,
    ApsAuthFlowKind FlowKind
);
