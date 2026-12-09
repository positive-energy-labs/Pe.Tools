using Pe.Aps.Auth;
using Pe.Shared.ApsAuth;
using Pe.Aps.Core;

namespace Pe.Aps;

public sealed class Aps(IApsCredentialProvider authTokenProvider, bool allowInteractiveAuthorization = true) {
    private readonly ApsAuthenticationService _auth = new(authTokenProvider, allowInteractiveAuthorization);

    public string GetToken(ApsTokenRequest request) => this._auth.GetToken(request);
    public ApsTokenResult GetTokenResult(ApsTokenRequest request) => this._auth.GetTokenResult(request);
    public ApsPersistedTokenStatus GetPersistedTokenStatus(ApsTokenRequest request) =>
        this._auth.GetStatus(request);

    public void ClearPersistedTokens() => this._auth.Logout();

    public interface IOAuthTokenProvider : IApsCredentialProvider;

    public sealed class StaticAuthTokenProvider(string clientId, string? clientSecret) : IOAuthTokenProvider {
        public string GetClientId() => clientId;
        public string GetClientSecret() => clientSecret ?? "";
    }
}
