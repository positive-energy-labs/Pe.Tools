using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Scripting.Context;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.RevitData.Serialization;
using System.Text;

namespace Pe.Shared.Portable.Tests.Run;

[TestFixture]
public sealed class RunContractsTests {
    [Test]
    public void Defaults_to_read_mode_and_disallow_irreversible_on_deserialization() {
        var req = JsonConvert.DeserializeObject<RunRequest>("""{"source":"WriteLine(1);"}""", RevitDataJson.Wire)!;
        Assert.That(req.Mode, Is.EqualTo(RunMode.Read));
        Assert.That(req.AllowIrreversible, Is.False);
        Assert.That(req.Validate(), Is.Empty);
    }

    [Test]
    public void Rejects_missing_target_and_ambiguous_source_plus_member() {
        var neither = new RunRequest();
        Assert.That(neither.Validate().Select(i => i.Code), Contains.Item("RUN_TARGET_REQUIRED"));
        Assert.Throws<BridgeOperationException>(() => neither.ThrowIfInvalid());

        var both = new RunRequest(Source: "WriteLine(1);", Member: "cs:Pe.Space.SweepPath.Nearest");
        Assert.That(both.Validate().Select(i => i.Code), Contains.Item("RUN_TARGET_AMBIGUOUS"));

        var bothSources = new RunRequest(
            Source: "WriteLine(1);",
            Workspace: new RunWorkspaceOptions(SourcePath: "src/Run.cs")
        );
        Assert.That(bothSources.Validate().Select(i => i.Code), Contains.Item("RUN_SOURCE_AMBIGUOUS"));

        var memberAndPod = new RunRequest(
            Member: "cs:Pe.Space.SweepPath.Nearest",
            Workspace: new RunWorkspaceOptions(SourcePath: "src/Run.cs")
        );
        Assert.That(memberAndPod.Validate().Select(i => i.Code), Contains.Item("RUN_TARGET_AMBIGUOUS"));
    }

    [Test]
    public void Accepts_valid_member_and_rejects_non_canonical_member_ids() {
        Assert.That(new RunRequest(Member: "cs:Pe.Space.SweepPath.Nearest").Validate(), Is.Empty);
        Assert.That(new RunRequest(Member: "cs:Ducts.Network.Solve").Validate(), Is.Empty);

        foreach (var bad in new[] {
            "Pe.Space.SweepPath.Nearest",
            "cs:SingleSegment",
            "cs:Pe.Space.SweepPath.Nearest`1",
            "cs:Pe.Space.SweepPath.Nearest()",
            "cs:Pe.Space..Nearest",
            "cs:Pe.Space.123Bad.Nearest"
        }) {
            var issues = new RunRequest(Member: bad).Validate();
            Assert.That(issues.Select(i => i.Code), Contains.Item("INVALID_MEMBER_ID"), $"Expected rejection for '{bad}'");
        }
    }

    [Test]
    public void AllowIrreversible_is_valid_only_in_commit_mode() {
        Assert.That(
            new RunRequest(Source: "x", Mode: RunMode.Read, AllowIrreversible: true).Validate().Select(i => i.Code),
            Contains.Item("ALLOW_IRREVERSIBLE_REQUIRES_COMMIT")
        );
        Assert.That(
            new RunRequest(Source: "x", Mode: RunMode.Preview, AllowIrreversible: true).Validate().Select(i => i.Code),
            Contains.Item("ALLOW_IRREVERSIBLE_REQUIRES_COMMIT")
        );
        Assert.That(
            new RunRequest(Source: "x", Mode: RunMode.Commit, AllowIrreversible: true).Validate(),
            Is.Empty
        );
    }

    [Test]
    public void ResultSpill_keeps_small_payloads_inline_and_spills_over_one_mib_with_sha256() {
        var dir = Path.Combine(Path.GetTempPath(), $"pe-run-spill-{Guid.NewGuid():N}");
        try {
            var smallJson = """{"ok":true,"count":42}""";
            var (smallInline, smallArtifact) = RunResultSpill.Materialize(
                smallJson,
                () => Path.Combine(dir, "unused.json")
            );
            Assert.That(smallArtifact, Is.Null);
            Assert.That(smallInline, Is.Not.Null);
            Assert.That(smallInline!["count"]!.Value<int>(), Is.EqualTo(42));
            Assert.That(Directory.Exists(dir), Is.False);

            var payload = new string('A', RunWireLimits.InlineResultMaxBytes + 128);
            var result = new ScriptResult();
            result.Set(new { blob = payload });
            Assert.Throws<InvalidOperationException>(() => result.Set("again"));
            var largeJson = JsonConvert.SerializeObject(result.Data, RevitDataJson.Wire);
            var (largeInline, largeArtifact) = RunResultSpill.Materialize(
                largeJson,
                () => Path.Combine(dir, "result.json")
            );
            Assert.That(largeInline, Is.Null);
            Assert.That(largeArtifact, Is.Not.Null);
            Assert.That(File.Exists(largeArtifact!.ArtifactPath), Is.True);
            var diskBytes = File.ReadAllBytes(largeArtifact.ArtifactPath);
            Assert.That(JObject.Parse(Encoding.UTF8.GetString(diskBytes)).Value<string>("blob"), Is.EqualTo(payload));
            Assert.That(largeArtifact.Bytes, Is.EqualTo(diskBytes.Length));
            Assert.That(largeArtifact.Bytes, Is.GreaterThan(RunWireLimits.InlineResultMaxBytes));
            Assert.That(largeArtifact.Sha256, Is.EqualTo(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(diskBytes)).ToLowerInvariant()));
        } finally {
            if (Directory.Exists(dir))
                Directory.Delete(dir, recursive: true);
        }
    }

    [Test]
    public void CsMemberId_FromMethod_strips_generic_arity_and_formats_nested_types() {
        var method = typeof(OuterSample.GenericSample<int>).GetMethod(nameof(OuterSample.GenericSample<int>.Compute))!;
        var id = CsMemberId.FromMethod(method);
        Assert.That(id, Is.EqualTo("cs:Pe.Shared.Portable.Tests.Run.RunContractsTests.OuterSample.GenericSample.Compute"));
        Assert.That(CsMemberId.IsValid(id), Is.True);
    }

    private static class OuterSample {
        public sealed class GenericSample<T> {
            public static int Compute() => 1;
        }
    }
}
