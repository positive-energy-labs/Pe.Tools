using System.Text.Json;
using Pe.Shared.StorageRuntime;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ApsCredentialFixturesTests {
    private sealed record Fixture(string Name, string Bytes, bool Accepted, string? Id, string? Secret);

    [Test]
    public void Credentials_match_the_host_fixtures_and_preserve_the_file() {
        var fixtures = JsonSerializer.Deserialize<Fixture[]>(
            File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "aps-credentials.fixture.json")),
            new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        var dir = Directory.CreateTempSubdirectory("pe-aps-credential-").FullName;
        try {
            var source = new ApsCredentialSource();
            var path = source.ResolveCredentialsPath(dir);
            foreach (var fixture in fixtures) {
                File.WriteAllText(path, fixture.Bytes);
                if (fixture.Accepted) {
                    var credentials = source.ReadCredentials(dir);
                    Assert.That(credentials.WebClientId, Is.EqualTo(fixture.Id), fixture.Name);
                    Assert.That(credentials.WebClientSecret, Is.EqualTo(fixture.Secret), fixture.Name);
                } else {
                    Assert.Throws<InvalidOperationException>(() => source.ReadCredentials(dir), fixture.Name);
                }
                Assert.That(File.ReadAllText(path), Is.EqualTo(fixture.Bytes), fixture.Name);
            }
        } finally {
            Directory.Delete(dir, recursive: true);
        }
    }
}
