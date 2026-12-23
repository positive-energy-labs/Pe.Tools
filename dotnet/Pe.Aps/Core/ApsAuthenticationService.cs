using Pe.Shared.ApsAuth;
using Newtonsoft.Json;
using Pe.Aps.Auth;
using Serilog;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Text;

namespace Pe.Aps.Core;

internal sealed class ApsAuthenticationService(
    IApsCredentialProvider credentialProvider,
    bool allowInteractiveAuthorization = true
) {
    private readonly IApsCredentialProvider _credentialProvider = credentialProvider;
    private readonly PersistedApsTokenStore _store = new();

    private const string Endpoint = "https://developer.api.autodesk.com/authentication/v2/";
    private const int CallbackPort = 8080;
    private const int DefaultExpirationSeconds = 3600;
    private const int ExpirationBufferSeconds = 60;
    private static readonly Uri CallbackUri = new($"http://localhost:{CallbackPort}/api/aps/callback/oauth");
    private static readonly TimeSpan InteractiveAuthorizationTimeout = TimeSpan.FromMinutes(5);
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(15) };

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
                return RequestToken(clientId, clientSecret, new() {
                    ["grant_type"] = "client_credentials",
                    ["scope"] = string.Join(" ", scopes)
                });

            if (request.FlowKind != ApsAuthFlowKind.ThreeLeggedConfidential)
                throw new ArgumentOutOfRangeException(nameof(request.FlowKind), request.FlowKind, null);

            if (!string.IsNullOrWhiteSpace(current?.RefreshToken)) {
                try {
                    return RequestToken(clientId, clientSecret, new() {
                        ["grant_type"] = "refresh_token",
                        ["refresh_token"] = current!.RefreshToken,
                        ["scope"] = string.Join(" ", scopes)
                    });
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

        var interactiveToken = PerformInteractiveAuthorizationFlow(clientId, clientSecret, scopes);
        return this._store.PublishInteractiveToken(key, interactiveToken);
    }

    private static PersistedTokenRecord PerformInteractiveAuthorizationFlow(
        string clientId,
        string clientSecret,
        IReadOnlyList<string> scopes
    ) {
        var state = Guid.NewGuid().ToString("N");
        using var listener = new LoopbackAuthorizationListener();
        listener.Start();

        var authorizeUrl = $"{Endpoint}authorize?client_id={WebUtility.UrlEncode(clientId)}&response_type=code"
            + $"&redirect_uri={WebUtility.UrlEncode(CallbackUri.ToString())}&state={state}"
            + $"&scope={WebUtility.UrlEncode(string.Join(" ", scopes))}";
        _ = Process.Start(new ProcessStartInfo(authorizeUrl) { UseShellExecute = true });

        var callback = listener.WaitForCodeAsync(state);
        if (Task.WaitAny([callback], InteractiveAuthorizationTimeout) < 0)
            throw new TimeoutException("The Autodesk sign-in was not completed in time.");
        return RequestToken(clientId, clientSecret, new() {
            ["grant_type"] = "authorization_code",
            ["code"] = callback.GetAwaiter().GetResult(),
            ["redirect_uri"] = CallbackUri.ToString()
        });
    }

    private static PersistedTokenRecord RequestToken(string clientId, string clientSecret, Dictionary<string, string> form) {
        using var request = new HttpRequestMessage(HttpMethod.Post, Endpoint + "token") {
            Content = new FormUrlEncodedContent(form)
        };
        request.Headers.Accept.ParseAdd("application/json");
        request.Headers.UserAgent.ParseAdd("Pe.Tools");
        request.Headers.Authorization = new AuthenticationHeaderValue("Basic",
            Convert.ToBase64String(Encoding.UTF8.GetBytes(clientId + ":" + clientSecret)));
        request.Headers.ExpectContinue = false;
        using var response = Http.SendAsync(request).ConfigureAwait(false).GetAwaiter().GetResult();
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException($"Autodesk refused the {form["grant_type"]} request with status {(int)response.StatusCode}.");

        var token = JsonConvert.DeserializeObject<TokenResponse>(
            response.Content.ReadAsStringAsync().ConfigureAwait(false).GetAwaiter().GetResult());
        if (token is null || string.IsNullOrWhiteSpace(token.AccessToken))
            throw new InvalidOperationException("APS did not return an access token.");
        return new PersistedTokenRecord {
            AccessToken = token.AccessToken,
            RefreshToken = !string.IsNullOrWhiteSpace(token.RefreshToken) ? token.RefreshToken
                : form.TryGetValue("refresh_token", out var previous) ? previous : "",
            ExpiresAtUtc = DateTime.UtcNow.AddSeconds(token.ExpiresIn ?? DefaultExpirationSeconds)
        };
    }

    private sealed class TokenResponse {
        [JsonProperty("access_token")] public string AccessToken { get; init; } = "";
        [JsonProperty("refresh_token")] public string RefreshToken { get; init; } = "";
        [JsonProperty("expires_in")] public int? ExpiresIn { get; init; }
    }

    private static ApsTokenResult CreateTokenResult(PersistedTokenRecord token, ApsTokenRequest request) =>
        new(
            token.AccessToken,
            token.ExpiresAtUtc,
            request.ScopeProfile,
            request.FlowKind
        );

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
            return clientSecret!;

        throw request.FlowKind switch {
            ApsAuthFlowKind.TwoLegged => new InvalidOperationException("A client secret is required for 2-legged APS authentication."),
            ApsAuthFlowKind.ThreeLeggedConfidential => new InvalidOperationException(
                "A client secret is required for shared APS 3-legged authentication. Use the configured web app credentials."
            ),
            _ => new ArgumentOutOfRangeException(nameof(request.FlowKind), request.FlowKind, null)
        };
    }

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

        public async Task<string> WaitForCodeAsync(string state) {
            using var client = await this._listener.AcceptTcpClientAsync().ConfigureAwait(false);
            using var stream = client.GetStream();
            using var reader = new StreamReader(stream, Encoding.UTF8, false, 4096, true);

            var requestLine = await reader.ReadLineAsync().ConfigureAwait(false);
            while (!string.IsNullOrEmpty(await reader.ReadLineAsync().ConfigureAwait(false))) {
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

            var parts = requestLine!.Split([' '], StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2 || !string.Equals(parts[0], "GET", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("APS authorization callback used an unsupported request format.");

            var requestUri = new Uri($"http://localhost{parts[1]}", UriKind.Absolute);
            if (requestUri.AbsolutePath != CallbackUri.AbsolutePath)
                throw new InvalidOperationException("The Autodesk authorization callback used an unexpected path.");
            return ParseQueryString(requestUri.Query);
        }

        private static Dictionary<string, string> ParseQueryString(string query) =>
            query.TrimStart('?')
                .Split(['&'], StringSplitOptions.RemoveEmptyEntries)
                .Select(segment => segment.Split(['='], 2))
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

            using var writer = new StreamWriter(stream, new UTF8Encoding(false), 4096, true);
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
