using Pe.Aps.Auth;
using Pe.Aps.Core;
using Pe.Shared.ApsAuth;
using Autodesk.Authentication.Model;
using System.Diagnostics;
using static Pe.Aps.Aps;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ApsAuthBoundaryTests {
    [Test]
    public void Delegated_aps_scope_profiles_share_one_refreshable_scope_set() {
        var parameterServiceScopes = ApsTokenRequest.ForParameterService().ResolveScopes();
        var automationUserScopes = ApsTokenRequest.ForAutomationUserContext().ResolveScopes();
        var automationManagementScopes = ApsTokenRequest.ForAutomationManagement().ResolveScopes();
        var artifactStorageScopes = ApsTokenRequest.ForAutomationArtifactStorage().ResolveScopes();

        Assert.Multiple(() => {
            Assert.That(parameterServiceScopes, Is.EqualTo(automationUserScopes));
            Assert.That(parameterServiceScopes, Does.Contain("code:all"));
            Assert.That(parameterServiceScopes, Does.Contain("data:read"));
            Assert.That(parameterServiceScopes, Does.Contain("bucket:read"));
            Assert.That(automationManagementScopes, Is.EqualTo(new[] { "code:all" }));
            Assert.That(artifactStorageScopes, Is.EqualTo(new[] { "bucket:create", "bucket:read", "data:read", "data:write" }));
        });
    }

    [Test]
    public void Persisted_aps_token_store_round_trips_and_deletes_entries_by_client_id() {
        var rootPath = Path.Combine(Path.GetTempPath(), $"pe-aps-auth-{Guid.NewGuid():N}");
        var tokenFilePath = Path.Combine(rootPath, "tokens.json");

        try {
            var store = new PersistedApsTokenStore(tokenFilePath);
            var clientAKey = "client-a|ThreeLeggedConfidential|account:read data:read";
            var clientBKey = "client-b|ThreeLeggedConfidential|account:read data:read";
            var expiresAt = new DateTime(2026, 4, 30, 12, 0, 0, DateTimeKind.Utc);

            store.GetOrUpdate(clientAKey, _ => new PersistedTokenRecord {
                AccessToken = "access-token-a",
                RefreshToken = "refresh-token-a",
                ExpiresAtUtc = expiresAt
            });
            store.GetOrUpdate(clientBKey, _ => new PersistedTokenRecord {
                AccessToken = "access-token-b",
                RefreshToken = "refresh-token-b",
                ExpiresAtUtc = expiresAt.AddHours(1)
            });

            var loaded = store.Load(clientAKey);
            var rawJson = File.ReadAllText(tokenFilePath);

            Assert.Multiple(() => {
                Assert.That(loaded, Is.Not.Null);
                Assert.That(loaded!.AccessToken, Is.EqualTo("access-token-a"));
                Assert.That(loaded.RefreshToken, Is.EqualTo("refresh-token-a"));
                Assert.That(loaded.ExpiresAtUtc, Is.EqualTo(expiresAt));
                Assert.That(rawJson, Does.Contain("protectedPayload"));
                Assert.That(rawJson, Does.Not.Contain("access-token-a"));
                Assert.That(rawJson, Does.Not.Contain("refresh-token-a"));
            });

            store.DeleteByClientId("client-a");

            Assert.Multiple(() => {
                Assert.That(store.Load(clientAKey), Is.Null);
                Assert.That(store.Load(clientBKey), Is.Not.Null);
            });
        } finally {
            TryDeleteDirectory(rootPath);
        }
    }

    [Test]
    public async Task Concurrent_requests_rotate_the_expired_token_once_and_status_reads_the_replacement() {
        var rootPath = Directory.CreateTempSubdirectory("pe-aps-refresh-").FullName;
        var path = Path.Combine(rootPath, "tokens.json");
        var request = ApsTokenRequest.ForParameterService();
        var key = $"client|{request.FlowKind}|{string.Join(" ", request.ResolveScopes())}";
        var store = new PersistedApsTokenStore(path);
        var credentials = new StaticAuthTokenProvider("client", "fixture");
        var refreshCount = 0;
        try {
            store.GetOrUpdate(key, _ => new PersistedTokenRecord {
                AccessToken = "expired-access-token",
                RefreshToken = "initial-refresh-token",
                ExpiresAtUtc = DateTime.UnixEpoch
            });
            ThreeLeggedToken Refresh(string _, string __, string refreshToken, IReadOnlyList<string> ___) {
                Interlocked.Increment(ref refreshCount);
                Assert.That(refreshToken, Is.EqualTo("initial-refresh-token"));
                return new ThreeLeggedToken {
                    AccessToken = "replacement-access-token",
                    RefreshToken = "replacement-refresh-token",
                    ExpiresIn = 3600
                };
            }
            var first = new ApsAuthenticationService(credentials, false, store, Refresh);
            var second = new ApsAuthenticationService(credentials, false, new PersistedApsTokenStore(path), Refresh);
            var tokens = await Task.WhenAll(
                Task.Run(() => first.GetTokenResult(request)),
                Task.Run(() => second.GetTokenResult(request)));

            Assert.Multiple(() => {
                Assert.That(refreshCount, Is.EqualTo(1));
                Assert.That(tokens.Select(token => token.AccessToken), Is.All.EqualTo("replacement-access-token"));
                Assert.That(store.Load(key)!.RefreshToken, Is.EqualTo("replacement-refresh-token"));
                Assert.That(second.GetStatus(request), Is.EqualTo(
                    new ApsPersistedTokenStatus(true, tokens[0].ExpiresAtUtc, true, request.ScopeProfile, request.FlowKind)));
                Assert.That(Directory.GetFiles(rootPath), Is.EqualTo(new[] { path }));
            });
        } finally {
            TryDeleteDirectory(rootPath);
        }
    }

    [Test]
    public async Task Status_completes_during_interactive_login_and_login_preserves_a_fresher_saved_token() {
        var rootPath = Directory.CreateTempSubdirectory("pe-aps-login-").FullName;
        var path = Path.Combine(rootPath, "tokens.json");
        var request = ApsTokenRequest.ForParameterService();
        var key = $"client|{request.FlowKind}|{string.Join(" ", request.ResolveScopes())}";
        var credentials = new StaticAuthTokenProvider("client", "fixture");
        var store = new PersistedApsTokenStore(path);
        var browserOpened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finishBrowser = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var browserExpiry = DateTime.UtcNow.AddHours(1);
        var authorizing = new ApsAuthenticationService(credentials, true, store, authorize: (_, _, _) => {
            browserOpened.SetResult();
            finishBrowser.Task.GetAwaiter().GetResult();
            return new PersistedTokenRecord { AccessToken = "browser-access", ExpiresAtUtc = browserExpiry };
        });
        var readerStore = new PersistedApsTokenStore(path);
        var reader = new ApsAuthenticationService(credentials, false, readerStore);
        var login = Task.Run(() => authorizing.Login(request));
        try {
            var deadline = TimeSpan.FromSeconds(5);
            await browserOpened.Task.WaitAsync(deadline);
            var readTime = Stopwatch.StartNew();
            var status = await Task.Run(() => reader.GetStatus(request)).WaitAsync(deadline);
            Assert.That(readTime.Elapsed, Is.LessThan(deadline));
            Assert.That(status.Exists, Is.False);
            Assert.That(login.IsCompleted, Is.False);
            TestContext.Progress.WriteLine($"Status completed in {readTime.Elapsed.TotalMilliseconds:F1} ms while login was waiting.");

            var fresherExpiry = browserExpiry.AddHours(1);
            readerStore.GetOrUpdate(key, _ => new PersistedTokenRecord {
                AccessToken = "fresher-access",
                ExpiresAtUtc = fresherExpiry
            });
            finishBrowser.SetResult();

            Assert.That((await login.WaitAsync(deadline)).ExpiresAtUtc, Is.EqualTo(fresherExpiry));
            Assert.That(readerStore.Load(key)?.AccessToken, Is.EqualTo("fresher-access"));
        } finally {
            finishBrowser.TrySetResult();
            try { await login; }
            finally { TryDeleteDirectory(rootPath); }
        }
    }

    [Test]
    public void A_failed_update_or_torn_store_leaves_every_existing_byte_intact() {
        var rootPath = Directory.CreateTempSubdirectory("pe-aps-atomic-").FullName;
        var path = Path.Combine(rootPath, "tokens.json");
        try {
            var store = new PersistedApsTokenStore(path);
            store.GetOrUpdate("key", _ => new PersistedTokenRecord { AccessToken = "original" });
            var original = File.ReadAllBytes(path);
            Assert.Throws<InvalidOperationException>(() =>
                store.GetOrUpdate("key", _ => throw new InvalidOperationException("fixture")));
            Assert.That(File.ReadAllBytes(path), Is.EqualTo(original));

            File.WriteAllText(path, "{\"entries\":[");
            Assert.Throws<IOException>(() => store.DeleteByClientId("key"));
            Assert.That(File.ReadAllText(path), Is.EqualTo("{\"entries\":["));
            Assert.That(Directory.GetFiles(rootPath), Is.EqualTo(new[] { path }));
        } finally {
            TryDeleteDirectory(rootPath);
        }
    }

    private static void TryDeleteDirectory(string path) {
        try {
            if (Directory.Exists(path))
                Directory.Delete(path, true);
        } catch {
            // Best-effort test cleanup.
        }
    }
}
