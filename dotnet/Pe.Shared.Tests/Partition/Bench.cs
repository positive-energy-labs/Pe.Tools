using System.Diagnostics;
using System.IO.Compression;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Partition;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Partition.Tests;

[TestFixture, Explicit("bench: writes .artifacts/runs/bench and needs python with PIL")]
public sealed class Bench {
    private static string RepoRoot {
        get {
            var dir = new DirectoryInfo(TestContext.CurrentContext.TestDirectory);
            while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Pe.Tools.slnx"))) dir = dir.Parent;
            return dir?.FullName ?? throw new InvalidOperationException("Pe.Tools.slnx not found above the test directory");
        }
    }

    private static string ProjectDInput => Path.Combine(PrivateFixtures.Dir("project-d/partition"), "project-d-level-input.json");
    private static string ProjectDZones => Path.Combine(PrivateFixtures.Dir("project-d/partition"), "project-d-locked.json");

    private static bool FramingOn => Environment.GetEnvironmentVariable("PE_FRAMING_RAILS") != "0";
    private static bool KeepProposals => Environment.GetEnvironmentVariable("PE_BENCH_PROPOSALS") == "1";

    [Test]
    public void SharedWallInkPreservesCapturedAnswers() {
        static (string Result, bool Refused) Replay(PartitionInput input, RecordedProbes probes,
            Solve.BufferedBands? bands = null) {
            try {
                var answer = Solve.RunRails(input, probes.For(input), bands);
                return (JsonConvert.SerializeObject(answer with { Ms = 0 }), false);
            } catch (PartitionException ex) {
                return (ex.Message, true);
            }
        }

        var checkedZones = 0;
        foreach (var (name, inputs, probeDir) in Fixtures()) {
            var shared = new Solve.BufferedBands(inputs[0].Input);
            var freshProbes = RecordedProbes.For(probeDir);
            var sharedProbes = RecordedProbes.For(probeDir);
            var refusals = new HashSet<string>();
            foreach (var (zoneName, input) in inputs) {
                var fresh = Replay(input, freshProbes);
                Assert.That(Replay(input, sharedProbes, shared), Is.EqualTo(fresh), zoneName);
                if (fresh.Refused) {
                    refusals.Add(fresh.Result);
                    var geometry = input with { Proposals = [] };
                    fresh = Replay(geometry, freshProbes);
                    Assert.That(Replay(geometry, sharedProbes, shared), Is.EqualTo(fresh), zoneName);
                }
                if (!fresh.Refused) checkedZones++;
            }
            TestContext.Out.WriteLine($"{name}: {inputs.Length} identical zone outcomes"
                + (refusals.Count == 0 ? "" : $" (refused with proposals: {string.Join(", ", refusals)})"));
        }
        Assert.That(checkedZones, Is.GreaterThan(0));
    }

    [Test]
    public void RailsSolve() {
        var run = Path.Combine(RepoRoot, ".artifacts", "runs", "bench", DateTime.UtcNow.ToString("yyyyMMdd-HHmmss") + (FramingOn ? "-rails" : "-rails-noframing") + (KeepProposals ? "-proposals" : ""));
        Directory.CreateDirectory(run);
        var failures = new List<string>();
        var networkDir = Directory.CreateDirectory(Path.Combine(RepoRoot, ".artifacts", "runs", "rails",
            Environment.GetEnvironmentVariable("PE_RAILS_RUN") ?? "w2", "data")).FullName;
        var selected = Environment.GetEnvironmentVariable("PE_BENCH_FIXTURES")?.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries) ?? [];
        var fixtures = Fixtures().Where(f => selected.Length == 0 || selected.Contains(f.Name, StringComparer.Ordinal)).ToList();
        Assert.That(fixtures, Is.Not.Empty, "PE_BENCH_FIXTURES matched no fixtures");
        foreach (var (name, inputs, probeDir) in fixtures) {
            var probes = RecordedProbes.For(probeDir);
            var dir = Path.Combine(run, name);
            Directory.CreateDirectory(dir);
            var answers = new List<PartitionAnswer>();
            try {
                foreach (var (zoneName, captured) in inputs) {
                    var input = captured with { Proposals = KeepProposals ? captured.Proposals : [], Knobs = captured.Knobs with { FramingRails = FramingOn } };
                    var answer = Solve.RunRails(input, probes.For(input));
                    answers.Add(answer);
                    RailsRun.Write(Path.Combine(dir, zoneName), zoneName, input, answer,
                        name is "project-a-live" or "project-d-level1" ? networkDir : null);
                }
            } catch (Exception e) {
                File.WriteAllText(Path.Combine(dir, "failure.txt"), $"{name}, zone index {answers.Count}\n{e}");
                failures.Add($"{name}, zone index {answers.Count}: {e.Message}");
                continue;
            }
            File.WriteAllText(Path.Combine(dir, "answer.json"), JsonConvert.SerializeObject(new {
                Zones = inputs.Select(i => i.Input.ZoneLoops).ToArray(),
                Rooms = answers.SelectMany((a, zi) => a.Rooms.Select(r => new { Zone = zi, r.Index, Disposition = r.Disposition.ToString(), r.Reason, r.AreaSqft, r.Loop, r.Holes, r.InkBacked })).ToArray(),
                Accounting = answers.Select(a => a.Accounting).ToArray(),
                Ms = answers.Sum(a => a.Ms),
            }));
            File.WriteAllText(Path.Combine(dir, "detail.json"), JsonConvert.SerializeObject(answers));
            File.WriteAllText(Path.Combine(dir, "ink.json"), JsonConvert.SerializeObject(new {
                Knee = inputs[0].Input.Knee.Elements.SelectMany(e => e.Pieces).ToArray(),
                Header = inputs[0].Input.Header.Elements.SelectMany(e => e.Pieces).ToArray(),
            }));
            var first = inputs[0].Input;
            var rails = Rails.From(first with { Knobs = first.Knobs with { FramingRails = FramingOn } });
            TestContext.Out.WriteLine($"{name}: {answers.Sum(a => a.Rooms.Count)} rooms in {answers.Sum(a => a.Ms):F0} ms, "
                + $"{rails.Count} rails ({rails.Count(r => r.Source == Rails.Framing)} framing), "
                + (probes.Recorded ? $"probes {probes.Hits} recorded, {probes.Misses} stubbed" : "probes stubbed"));
        }
        Python("metrics.py", run);
        Python("render.py", run);
        TestContext.Out.WriteLine(run);
        Assert.That(failures, Is.Empty, string.Join("\n", failures));
    }

    private static IEnumerable<(string Name, (string Name, PartitionInput Input)[] Inputs, string? ProbeDir)> Fixtures() {
        yield return ("project-a-live", [("project-a-live", Gz("project-a/partition/live"))], "project-a/partition/live");
        yield return ("project-a-main-09", [("project-a-main-09", Main09())], null);
        yield return ("project-a-main-09-doors", [("project-a-main-09-doors", Gz("project-a/partition/main-09-doors"))], "project-a/partition/main-09-doors");
        yield return ("project-c-live", [("project-c-live", Gz("project-c/partition/live"))], "project-c/partition/live");
        yield return ("project-c-level2", [("project-c-level2", Gz("project-c/partition/level2"))], null);
        yield return ("project-d-level1", ProjectD(), "project-d/partition");
        if (!Directory.Exists(PrivateFixtures.Root)) yield break;
        foreach (var level in Directory.GetDirectories(PrivateFixtures.Root).SelectMany(m => Directory.Exists(Path.Combine(m, "partition"))
                     ? Directory.GetDirectories(Path.Combine(m, "partition")) : []).Where(l => File.Exists(Path.Combine(l, "zones.json"))).Order()) {
            var model = Path.GetFileName(Path.GetDirectoryName(Path.GetDirectoryName(level)))!;
            var captured = Gz($"{model}/partition/{Path.GetFileName(level)}");
            var inputs = JArray.Parse(File.ReadAllText(Path.Combine(level, "zones.json")))
                .Select((z, i) => ($"{model}-{Path.GetFileName(level)}-{i}", captured with { ZoneLoops = z["Loops"]!.ToObject<double[][]>()! })).ToArray();
            yield return ($"{model}-{Path.GetFileName(level)}", inputs, null);
        }
    }

    private static PartitionInput Gz(string fixture) {
        using var file = File.OpenRead(Path.Combine(PrivateFixtures.Dir(fixture), "partition-input.json.gz"));
        using var gzip = new GZipStream(file, CompressionMode.Decompress);
        using var reader = new StreamReader(gzip);
        return JsonConvert.DeserializeObject<PartitionInput>(reader.ReadToEnd())!;
    }

    private static PartitionInput Main09() {
        var dir = PrivateFixtures.Dir("project-a/partition/main-09");
        SliceAnswer Load(string name) { using var fs = File.OpenRead(Path.Combine(dir, name)); return SliceJson.Read(fs); }
        var knee = Load("knee.json");
        var zone = JObject.Parse(File.ReadAllText(Path.Combine(dir, "zone.json")));
        return new PartitionInput(knee, Load("header.json"), [zone["loop"]!.Select(v => (double)v!).ToArray()], (double)zone["levelZ"]!,
            Knobs.Default, [], "historical synthetic fixture", []);
    }

    private static (string Name, PartitionInput Input)[] ProjectD() {
        var level = JsonConvert.DeserializeObject<PartitionInput>(File.ReadAllText(ProjectDInput))!;
        return JArray.Parse(File.ReadAllText(ProjectDZones))
            .Where(r => (double)r["Sqft"]! > 200)
            .Select(r => ($"project-d-{(long)r["ElementId"]!}", WithZone(level, r)))
            .ToArray();
    }

    internal static PartitionInput WithZone(PartitionInput level, JToken zone) {
        double[] Flat(JToken ring) => ring.SelectMany(p => new[] { (double)p[0]!, (double)p[1]! }).ToArray();
        return level with { ZoneLoops = [Flat(zone["Outer"]!), .. (zone["Holes"] as JArray ?? []).Select(Flat)] };
    }

    private static void Python(string script, string run) {
        var p = Process.Start(new ProcessStartInfo("python", $"\"{Path.Combine(RepoRoot, "eval", "partition", script)}\" \"{run}\"") {
            RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false,
        })!;
        TestContext.Out.Write(p.StandardOutput.ReadToEnd());
        var err = p.StandardError.ReadToEnd();
        p.WaitForExit();
        Assert.That(p.ExitCode, Is.EqualTo(0), $"{script} failed:\n{err}");
    }
}
