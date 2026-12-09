using System.Text.Json;
using System.Text.Json.Serialization;
using Pe.Aps.Auth;
using Pe.Shared.ApsAuth;
using Pe.Shared.Product;
using Pe.Shared.StorageRuntime;
using static Pe.Aps.Aps;

namespace Pe.Host.Tray;

// A private stdio door on the native executable, separate from its WebView messages.
internal static class ApsCommand {
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        Converters = { new JsonStringEnumConverter(allowIntegerValues: false) }
    };

    internal static int Run(ProductLane lane, string root, string[] args, TextReader input, TextWriter output) {
        string operation;
        try {
            if (args.Length != 2) throw new ArgumentException();
            operation = args[1];
            ProductRuntimeLayout.Configure(lane, root);
        } catch (Exception ex) when (ex is ArgumentException or InvalidOperationException) {
            return Write(output, Failure(2, "invalidRequest"));
        }

        if (operation != "serve")
            return Write(output, Execute(() => new Request(operation,
                JsonSerializer.Deserialize<ApsTokenRequest>(input.ReadLine() ?? "{}", Json))));

        // The caller closes stdin to retire this child. An admitted refresh finishes its store write first.
        while (input.ReadLine() is { } line)
            Write(output, Execute(() => JsonSerializer.Deserialize<Request>(line, Json), allowLogin: false));
        return 0;
    }

    private static Reply Execute(Func<Request?> read, bool allowLogin = true) {
        try {
            var request = read();
            if (request?.Operation is not ("status" or "login" or "logout" or "token") ||
                (request.Operation == "login" && !allowLogin))
                return Failure(2, "invalidRequest");
            var input = request.RequestBody ?? new ApsTokenRequest();
            var credentials = new ApsCredentialSource().ReadCredentialsFile();
            var clientId = credentials.ApsWebClientId1?.Trim();
            var secret = credentials.ApsWebClientSecret1?.Trim();
            if (string.IsNullOrEmpty(clientId) ||
                (request.Operation is "login" or "token" && string.IsNullOrEmpty(secret)))
                return Failure(3, "credentials");

            var service = new ApsAuthService(new StaticAuthTokenProvider(clientId, secret),
                allowInteractiveAuthorization: request.Operation == "login");
            var result = request.Operation switch {
                "status" => (object)service.GetStatus(input),
                "login" => service.Login(input),
                "token" => service.GetTokenResult(input),
                _ => Logout(service)
            };
            return new Reply(0, result, null);
        } catch (JsonException) {
            return Failure(2, "invalidRequest");
        } catch (ApsSignInRequiredException) {
            return Failure(4, "signInRequired");
        } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.Cryptography.CryptographicException) {
            return Failure(5, "stateUnavailable");
        } catch (InvalidOperationException ex) when (ex.InnerException is Newtonsoft.Json.JsonException) {
            return Failure(3, "credentials");
        } catch (Exception) {
            // Provider exceptions can carry HTTP bodies or request credentials.
            return Failure(6, "authFailed");
        }
    }

    private static ApsLogoutResult Logout(ApsAuthService service) {
        service.Logout();
        return new ApsLogoutResult(true);
    }

    private static Reply Failure(int exitCode, string problem) => new(exitCode, null, problem);

    private static int Write(TextWriter output, Reply reply) {
        output.WriteLine(JsonSerializer.Serialize(reply, Json));
        output.Flush();
        return reply.ExitCode;
    }

    private sealed record Request(string Operation, ApsTokenRequest? RequestBody);
    private sealed record Reply(int ExitCode, object? Result, string? Problem);
}
