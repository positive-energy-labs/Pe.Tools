using Pe.Shared.ApsAuth;
using Pe.Aps.Core;

namespace Pe.Aps.Auth;

public sealed class ApsAuthService(IApsCredentialProvider credentialProvider, bool allowInteractiveAuthorization = true) {
    private readonly ApsAuthenticationService _auth = new(credentialProvider, allowInteractiveAuthorization);

    public ApsPersistedTokenStatus GetStatus(ApsTokenRequest request) => this._auth.GetStatus(request);

    public ApsTokenResult GetTokenResult(ApsTokenRequest request) => this._auth.GetTokenResult(request);

    public ApsPersistedTokenStatus Login(
        ApsTokenRequest request,
        Action<string>? log = null
    ) {
        log?.Invoke($"Auth: acquiring {request.FlowKind} token for {request.ScopeProfile}");
        return this._auth.Login(request);
    }

    public void Logout() => this._auth.Logout();
}

public sealed class ApsSignInRequiredException(Exception? cause = null)
    : InvalidOperationException("An Autodesk sign-in is required. Run APS login, then retry.", cause);
