using Pe.Shared.ApsAuth;
using Autodesk.Authentication;
using Autodesk.Authentication.Model;
using Autodesk.SDKManager;
using Pe.Aps.Auth;
using Serilog;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Pe.Aps.Core;

internal sealed class ApsAuthenticationService(
    IApsCredentialProvider credentialProvider,
    bool allowInteractiveAuthorization = true,
    PersistedApsTokenStore? store = null,
    Func<string, string, string, IReadOnlyList<string>, ThreeLeggedToken>? refresh = null,
    Func<string, string, IReadOnlyList<string>, PersistedTokenRecord>? authorize = null
) {
    private static readonly IReadOnlyDictionary<string, Scopes> ScopeMap =
        new Dictionary<string, Scopes>(StringComparer.OrdinalIgnoreCase) {
            ["account:read"] = Scopes.AccountRead,
            ["account:write"] = Scopes.AccountWrite,
            ["bucket:create"] = Scopes.BucketCreate,
            ["bucket:delete"] = Scopes.BucketDelete,
            ["bucket:read"] = Scopes.BucketRead,
            ["bucket:update"] = Scopes.BucketUpdate,
            ["code:all"] = Scopes.CodeAll,
            ["data:create"] = Scopes.DataCreate,
            ["data:read"] = Scopes.DataRead,
            ["data:search"] = Scopes.DataSearch,
            ["data:write"] = Scopes.DataWrite,
            ["openid"] = Scopes.OpenId,
            ["user-profile:read"] = Scopes.UserProfileRead,
            ["user:read"] = Scopes.UserRead,
            ["user:write"] = Scopes.UserWrite,
            ["viewables:read"] = Scopes.ViewablesRead
        };

    private readonly IApsCredentialProvider _credentialProvider = credentialProvider;
    private readonly PersistedApsTokenStore _store = store ?? new();
    private readonly Func<string, string, string, IReadOnlyList<string>, ThreeLeggedToken> _refresh = refresh ?? ExecuteTokenRefresh;

    private const int CallbackPort = 8080;
    private const int DefaultExpirationSeconds = 3600;
    private const int ExpirationBufferSeconds = 60;
    private static readonly Uri CallbackUri = new($"http://localhost:{CallbackPort}/api/aps/callback/oauth");
    private static readonly TimeSpan InteractiveAuthorizationTimeout = TimeSpan.FromMinutes(5);
    private static readonly AuthenticationClient AuthenticationClient = CreateAuthenticationClient();

    private static AuthenticationClient CreateAuthenticationClient() {
        // A refresh can rotate its credential even when the response fails. Never retry it inside
        // the SDK, and time out the HTTP request itself so the mutex covers the whole local attempt.
        var resiliency = ResiliencyConfiguration.CreateDefault();
        resiliency.RetryCount = 0;
        var manager = SdkManagerBuilder.Create().Add(resiliency).Build();
        manager.ApsClient.Service.Client.Timeout = TimeSpan.FromSeconds(15);
        return new AuthenticationClient(manager);
    }

    public string GetToken(ApsTokenRequest request) => this.GetTokenResult(request).AccessToken;

    public ApsTokenResult GetTokenResult(ApsTokenRequest request) =>
        CreateTokenResult(this.AcquireToken(request), request);

    public ApsPersistedTokenStatus Login(ApsTokenRequest request) =>
        CreateStatus(this.AcquireToken(request), request);

    public ApsPersistedTokenStatus GetStatus(ApsTokenRequest request) =>
        CreateStatus(this._store.Load(TokenKey(this._credentialProvider.GetClientId(), request, request.ResolveScopes())), request);

    public void Logout() => this._store.DeleteByClientId(this._credentialProvider.GetClientId());

    private PersistedTokenRecord AcquireToken(ApsTokenRequest request) {
        var clientId = this._credentialProvider.GetClientId();
        if (string.IsNullOrWhiteSpace(clientId))
            throw new InvalidOperationException("APS client id is not configured.");

        var scopes = request.ResolveScopes();
        var clientSecret = RequireClientSecret(this._credentialProvider.GetClientSecret(), request);
        var key = TokenKey(clientId, request, scopes);
        var token = this._store.GetOrUpdate(key, current => {
            if (current != null && current.ExpiresAtUtc > DateTime.UtcNow.AddSeconds(ExpirationBufferSeconds))
                return current;

            if (request.FlowKind == ApsAuthFlowKind.TwoLegged)
                return PerformClientCredentialsFlow(clientId, clientSecret, scopes);

            if (request.FlowKind != ApsAuthFlowKind.ThreeLeggedConfidential)
                throw new ArgumentOutOfRangeException(nameof(request.FlowKind), request.FlowKind, null);

            if (!string.IsNullOrWhiteSpace(current?.RefreshToken)) {
                try {
                    return CreatePersistedTokenRecord(
                        this._refresh(clientId, clientSecret, current.RefreshToken, scopes), current.RefreshToken);
                } catch (Exception ex) {
                    if (!allowInteractiveAuthorization)
                        throw new ApsSignInRequiredException(ex);
                    Log.Warning("APS refresh failed ({ErrorType}). Opening Autodesk sign-in.", ex.GetType().Name);
                }
            }

            if (!allowInteractiveAuthorization)
                throw new ApsSignInRequiredException();

            return null;
        });
        if (token is not null) return token;

        var interactiveToken = (authorize ?? PerformInteractiveAuthorizationFlow)(clientId, clientSecret, scopes);
        return this._store.PublishInteractiveToken(key, interactiveToken);
    }

    private static PersistedTokenRecord PerformClientCredentialsFlow(
        string clientId,
        string clientSecret,
        IReadOnlyList<string> scopes
    ) {
        var token = AuthenticationClient
            .GetTwoLeggedTokenAsync(clientId, clientSecret, ToSdkScopes(scopes), true)
            .ConfigureAwait(false)
            .GetAwaiter()
            .GetResult();

        return CreatePersistedTokenRecord(token);
    }

    private static PersistedTokenRecord PerformInteractiveAuthorizationFlow(
        string clientId,
        string clientSecret,
        IReadOnlyList<string> scopes
    ) {
        var state = Guid.NewGuid().ToString("N");
        using var listener = new LoopbackAuthorizationListener();
        listener.Start();

        var authorizeUrl = AuthenticationClient.Authorize(
            clientId,
            ResponseType.Code,
            CallbackUri.ToString(),
            ToSdkScopes(scopes),
            state: state
        );
        _ = Process.Start(new ProcessStartInfo(authorizeUrl) { UseShellExecute = true });

        using var cts = new CancellationTokenSource(InteractiveAuthorizationTimeout);
        var code = listener.WaitForCodeAsync(state, cts.Token)
            .ConfigureAwait(false)
            .GetAwaiter()
            .GetResult();
        var token = AuthenticationClient
            .GetThreeLeggedTokenAsync(clientId, code, CallbackUri.ToString(), clientSecret, null, true)
            .ConfigureAwait(false)
            .GetAwaiter()
            .GetResult();

        return CreatePersistedTokenRecord(token);
    }

    private static PersistedTokenRecord CreatePersistedTokenRecord(TwoLeggedToken token) =>
        new() {
            AccessToken = RequireAccessToken(token.AccessToken),
            RefreshToken = "",
            ExpiresAtUtc = ResolveExpiryUtc(token.ExpiresAt, token.ExpiresIn)
        };

    private static PersistedTokenRecord CreatePersistedTokenRecord(
        ThreeLeggedToken token,
        string? fallbackRefreshToken = null
    ) =>
        new() {
            AccessToken = RequireAccessToken(token.AccessToken),
            RefreshToken = string.IsNullOrWhiteSpace(token.RefreshToken) ? fallbackRefreshToken ?? "" : token.RefreshToken,
            ExpiresAtUtc = ResolveExpiryUtc(token.ExpiresAt, token.ExpiresIn)
        };

    private static string RequireAccessToken(string? value) =>
        string.IsNullOrWhiteSpace(value) ? throw new InvalidOperationException("APS did not return an access token.") : value;

    private static DateTime ResolveExpiryUtc(long? expiresAtUnixSeconds, int? expiresInSeconds) =>
        expiresAtUnixSeconds.HasValue
            ? DateTimeOffset.FromUnixTimeSeconds(expiresAtUnixSeconds.Value).UtcDateTime
            : DateTime.UtcNow.AddSeconds(expiresInSeconds ?? DefaultExpirationSeconds);

    private static ApsTokenResult CreateTokenResult(PersistedTokenRecord token, ApsTokenRequest request) =>
        new(
            token.AccessToken,
            token.ExpiresAtUtc,
            request.ScopeProfile,
            request.FlowKind
        );

    private static ThreeLeggedToken ExecuteTokenRefresh(
        string clientId,
        string clientSecret,
        string refreshToken,
        IReadOnlyList<string> scopes
    ) =>
        AuthenticationClient
            .RefreshTokenAsync(refreshToken, clientId, clientSecret, ToSdkScopes(scopes), true)
            .ConfigureAwait(false)
            .GetAwaiter()
            .GetResult();

    private static string TokenKey(string clientId, ApsTokenRequest request, IReadOnlyList<string> scopes) =>
        string.Join("|", clientId, request.FlowKind, string.Join(" ", scopes));

    private static ApsPersistedTokenStatus CreateStatus(
        PersistedTokenRecord? persisted,
        ApsTokenRequest request
    ) =>
        new(
            persisted != null,
            persisted?.ExpiresAtUtc,
            !string.IsNullOrWhiteSpace(persisted?.RefreshToken),
            request.ScopeProfile,
            request.FlowKind
        );

    private static string RequireClientSecret(string? clientSecret, ApsTokenRequest request) {
        if (!string.IsNullOrWhiteSpace(clientSecret))
            return clientSecret;

        throw request.FlowKind switch {
            ApsAuthFlowKind.TwoLegged => new InvalidOperationException("A client secret is required for 2-legged APS authentication."),
            ApsAuthFlowKind.ThreeLeggedConfidential => new InvalidOperationException(
                "A client secret is required for shared APS 3-legged authentication. Use the configured web app credentials."
            ),
            _ => new ArgumentOutOfRangeException(nameof(request.FlowKind), request.FlowKind, null)
        };
    }

    private static List<Scopes> ToSdkScopes(IReadOnlyList<string> scopes) =>
        scopes.Select(scope =>
            ScopeMap.TryGetValue(scope, out var sdkScope)
                ? sdkScope
                : throw new NotSupportedException($"APS scope '{scope}' is not mapped in Pe.Aps yet.")
        ).ToList();

    private sealed class LoopbackAuthorizationListener : IDisposable {
        private readonly TcpListener _listener = new(IPAddress.Loopback, CallbackPort);
        private bool _started;

        public void Start() {
            if (_started)
                return;

            this._listener.Start();
            var endpoint = (IPEndPoint)this._listener.LocalEndpoint;
            if (endpoint.Port != CallbackPort)
                throw new InvalidOperationException($"Failed to bind APS callback listener to port {CallbackPort}.");

            this._started = true;
        }

        public async Task<string> WaitForCodeAsync(string state, CancellationToken cancellationToken) {
            using var client = await this._listener.AcceptTcpClientAsync(cancellationToken).ConfigureAwait(false);
            await using var stream = client.GetStream();
            using var reader = new StreamReader(stream, Encoding.UTF8, false, 4096, true);

            var requestLine = await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false);
            while (!string.IsNullOrEmpty(await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false))) {
            }

            var query = ParseCallback(requestLine);
            var code = ReadQueryValue(query, "code");
            var accepted = string.Equals(ReadQueryValue(query, "state"), state, StringComparison.Ordinal) &&
                ReadQueryValue(query, "error") is null && code is not null;
            await WriteHtmlResponseAsync(stream, accepted).ConfigureAwait(false);
            return accepted ? code! : throw new InvalidOperationException("The Autodesk authorization callback was refused.");
        }

        private static Dictionary<string, string> ParseCallback(string? requestLine) {
            if (string.IsNullOrWhiteSpace(requestLine))
                throw new InvalidOperationException("APS authorization callback was empty.");

            var parts = requestLine.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2 || !string.Equals(parts[0], "GET", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("APS authorization callback used an unsupported request format.");

            var requestUri = new Uri($"http://localhost{parts[1]}", UriKind.Absolute);
            if (requestUri.AbsolutePath != CallbackUri.AbsolutePath)
                throw new InvalidOperationException("The Autodesk authorization callback used an unexpected path.");
            return ParseQueryString(requestUri.Query);
        }

        private static Dictionary<string, string> ParseQueryString(string query) =>
            query.TrimStart('?')
                .Split('&', StringSplitOptions.RemoveEmptyEntries)
                .Select(segment => segment.Split('=', 2))
                .ToDictionary(
                    pair => Uri.UnescapeDataString(pair[0]),
                    pair => Uri.UnescapeDataString(pair.Length > 1 ? pair[1] : ""),
                    StringComparer.OrdinalIgnoreCase
                );

        private static string? ReadQueryValue(IReadOnlyDictionary<string, string> query, string key) =>
            query.TryGetValue(key, out var value) && !string.IsNullOrWhiteSpace(value) ? value : null;

        private static async Task WriteHtmlResponseAsync(NetworkStream stream, bool accepted) {
            var body = accepted
                ? "<html><body><p>Autodesk authorization received. You can close this window.</p></body></html>"
                : "<html><body><p>Autodesk authorization was refused. Return to Pe.Tools and retry.</p></body></html>";

            await using var writer = new StreamWriter(stream, new UTF8Encoding(false), 4096, true);
            await writer.WriteAsync("HTTP/1.1 200 OK\r\n").ConfigureAwait(false);
            await writer.WriteAsync("Content-Type: text/html; charset=UTF-8\r\n").ConfigureAwait(false);
            await writer.WriteAsync($"Content-Length: {Encoding.UTF8.GetByteCount(body)}\r\n").ConfigureAwait(false);
            await writer.WriteAsync("Connection: close\r\n\r\n").ConfigureAwait(false);
            await writer.WriteAsync(body).ConfigureAwait(false);
            await writer.FlushAsync().ConfigureAwait(false);
        }

        public void Dispose() {
            if (this._started)
                this._listener.Stop();
        }
    }
}
