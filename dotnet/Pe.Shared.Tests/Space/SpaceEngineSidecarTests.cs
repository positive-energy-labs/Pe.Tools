using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Numerics;
using System.Text.Json;
using NUnit.Framework;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Store = Pe.Revit.Space.LinkedGeometryStore;

namespace Pe.Shared.Tests.Space;

[TestFixture, NonParallelizable]
public sealed class SpaceEngineSidecarTests {
    private const string ChaddsArtifact = "35cd3628b78dc143825f656e8aca6bfaa7874efc7f6b2671ddf8f92560930078.bin";
    private const string Key = "sidecar-proof";
    private string _fixtures = null!;
    private static string Root => FindRoot();

    [SetUp]
    public void CreateFixtures() {
        this._fixtures = Path.Combine(Root, ".artifacts", "space-engine-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(this._fixtures);
    }

    [TearDown]
    public void RemoveFixtures() => Directory.Delete(this._fixtures, recursive: true);

    [Test]
    public async Task EastGarageSweepAndSteerExerciseTheBuiltSidecar() {
        var scene = Path.Combine(Root, ".artifacts", "pe-tools", "cache", "space-scenes", ChaddsArtifact);
        var real = File.Exists(scene);
        double[] from = [447, 681.6, 13.8], to = [451, 681.6, 13.8];
        double[] corridor = [446.5, 678.6, 12.3, 451.5, 684.1, 16.8];
        const int rv7 = 6953852;
        if (!real) {
            scene = this.Scene("fallback.psc1", (rv7, Box(448.2, 680.75, 13, 450.6, 682.5, 14.8)),
                (731, Filler(19_988)));
        }

        using var sidecar = await Sidecar.Start();
        var load = await sidecar.Load(Key, scene);
        Assert.That(load.GetProperty("triangles").GetInt32(), Is.EqualTo(real ? 244_007 : 20_000));
        Assert.That(load.GetProperty("coverageComplete").GetBoolean(), Is.EqualTo(!real));
        var watch = Stopwatch.StartNew();
        var sweepTimes = new double[100];
        for (var i = 0; i < sweepTimes.Length; i++) {
            watch.Restart();
            var result = await sidecar.Sweep(Key, [from, to]);
            sweepTimes[i] = watch.Elapsed.TotalMilliseconds;
            Assert.That(Status(result), Is.EqualTo("HIT"));
            Assert.That(result.GetProperty("revitCalls").GetInt32(), Is.Zero);
            var witnesses = result.GetProperty("witnesses").EnumerateArray().ToArray();
            Assert.That(witnesses.Any(w => w.GetProperty("elementId").GetInt32() == rv7), Is.True);
            Assert.That(witnesses.All(w => w.GetProperty("distanceFt").GetDouble() <= 0), Is.True);
            if (real) Assert.That(witnesses.Select(w => w.GetProperty("elementId").GetInt32()), Does.Contain(7116019));
        }

        var solved = await sidecar.Solve(Key, corridor, from, to);
        Assert.That(Status(solved), Is.EqualTo(real ? "UNKNOWN" : "CLEAR"));
        Assert.That(solved.GetProperty("options")[0].GetProperty("polyline").GetArrayLength(), Is.GreaterThan(2));
        var token = Token(solved);
        var steerTimes = new double[30];
        for (var i = 0; i < steerTimes.Length; i++) {
            double[] waypoint = [447.30 + i % 10 * .052, 681.12 + i / 10 * .09, 13.8];
            watch.Restart();
            var result = await sidecar.Steer(Key, token, waypoint);
            steerTimes[i] = watch.Elapsed.TotalMilliseconds;
            Assert.That(Status(result), Is.EqualTo(real ? "UNKNOWN" : "CLEAR"));
            Assert.That(result.GetProperty("revitCalls").GetInt32(), Is.Zero);
            var option = result.GetProperty("option");
            var path = option.GetProperty("polyline").Deserialize<double[][]>()!;
            Assert.That(path, Has.Length.GreaterThan(3), "The direct waypoint-to-goal leg meets RV-7.");
            Assert.That(path.Any(p => p.SequenceEqual(waypoint)), Is.True);
            AssertVerified(option.GetProperty("segments"));
            AssertVerified((await sidecar.Sweep(Key, path)).GetProperty("segments"));
        }

        var health = await sidecar.Health();
        var sweepMedian = Median(sweepTimes);
        var steerMedian = Median(steerTimes);
        TestContext.Progress.WriteLine(FormattableString.Invariant(
            $"{(real ? "Chadds East Garage 244,007 triangles" : "Generated 20,000 triangles")}: loadMs={load.GetProperty("loadMs").GetDouble():F3}, bvhBuildMs={load.GetProperty("bvhBuildMs").GetDouble():F3}, loadResidentBytes={load.GetProperty("residentBytes").GetInt64()}, residentBytesWithRoute={health.GetProperty("residentBytes").GetInt64()}, sweepMedianMs={sweepMedian:F3}, sweepP95Ms={P95(sweepTimes):F3}, steerMedianMs={steerMedian:F3}, steerP95Ms={P95(steerTimes):F3}"));
        Assert.That(sweepMedian, Is.LessThan(5), "100 consecutive loopback sweeps.");
        Assert.That(steerMedian, Is.LessThan(20), "30 loopback waypoint edits, including the final exact sweeps.");
    }

    [Test]
    public async Task NewAndOldOccupiedBoundsInvalidateCorridorsAndRequireAThreeDimensionalDetour() {
        using var sidecar = await Sidecar.Start();
        var source = this.Scene("empty.psc1");
        await sidecar.Load(Key, source);
        double[] corridor = [-1, -.4, 1, 11, .4, 4], from = [0, 0, 1.5], to = [10, 0, 1.5], waypoint = [2, 0, 1.5];
        var original = await sidecar.Solve(Key, corridor, from, to, maxOptions: 3);
        Assert.That(Status(original), Is.EqualTo("CLEAR"));
        var options = original.GetProperty("options");
        Assert.That(options.GetArrayLength(), Is.EqualTo(3));
        foreach (var option in options.EnumerateArray()) AssertVerified(option.GetProperty("segments"));
        var delta = await sidecar.Post("/worlds/delta", new {
            worldKey = Key, newRevision = 2, upsertedElements = new[] {
                new { elementId = 8, category = "Structural Framing", triangles = Box(4, -1, 0, 6, 1, 2.4) }
            }
        });
        Assert.That(delta.GetProperty("dirtyBoundsCount").GetInt32(), Is.EqualTo(1));
        Assert.That(delta.GetProperty("invalidatedRoutes").GetInt32(), Is.EqualTo(1));
        Assert.That((await sidecar.Steer(Key, Token(original), waypoint, HttpStatusCode.Conflict)).GetProperty("error").GetString(), Is.EqualTo("stale"));
        Assert.That(Status(await sidecar.Sweep(Key, [from, to])), Is.EqualTo("HIT"));

        var detour = await sidecar.Solve(Key, corridor, from, to);
        Assert.That(Status(detour), Is.EqualTo("CLEAR"));
        var path = detour.GetProperty("options")[0].GetProperty("polyline").Deserialize<double[][]>()!;
        Assert.That(path.Max(p => p[2]), Is.GreaterThan(2.4));
        Assert.That(Status(await sidecar.Sweep(Key, path)), Is.EqualTo("CLEAR"));

        var moved = await sidecar.Post("/worlds/delta", new {
            worldKey = Key, newRevision = 3, upsertedElements = new[] {
                new { elementId = 8, category = "Structural Framing", triangles = Box(4, 20, 0, 6, 22, 2.4) }
            }
        });
        Assert.That(moved.GetProperty("dirtyBoundsCount").GetInt32(), Is.EqualTo(2));
        Assert.That(moved.GetProperty("invalidatedRoutes").GetInt32(), Is.EqualTo(1));
        await sidecar.Steer(Key, Token(detour), waypoint, HttpStatusCode.Conflict);

        var clear = await sidecar.Solve(Key, corridor, from, to);
        var removed = await sidecar.Post("/worlds/delta", new { worldKey = Key, newRevision = 4, removedElementIds = new[] { 8 } });
        Assert.That(removed.GetProperty("invalidatedRoutes").GetInt32(), Is.Zero);
        Assert.That((await sidecar.Steer(Key, Token(clear), waypoint)).GetProperty("revision").GetInt64(), Is.EqualTo(4));
        await sidecar.Post("/worlds/delta", new { worldKey = Key, newRevision = 5, uncertain = true });
        await sidecar.Steer(Key, Token(clear), waypoint, HttpStatusCode.Conflict);
        Assert.That(Status(await sidecar.Sweep(Key, [from, to])), Is.EqualTo("UNKNOWN"));
    }

    [Test]
    public async Task Schema8WorksetsPlacementAndChecksumsAreReadFromARealSegment() {
        var folder = Path.Combine(this._fixtures, "segments");
        using (var store = new Store(folder) { Worksets = "1,2" }.Open()) {
            store.Read("proof-address", () => new Store.Geometry(
                [new PrimRow(0, 7, "proof-uid", "Floors", PrimKind.Solid, new Aabb(0, 0, 0, 1, 1, 0), 1)],
                [new Tri { A = Vector3.Zero, B = Vector3.UnitX, C = Vector3.UnitY }],
                new Acquisition(new Placement("doc", "link"), "proof-uid", AcquisitionOutcome.Acquired, AcquisitionReason.None)), 7);
        }
        Store.ResetIndexForTests(folder);
        var file = Directory.GetFiles(folder, "*.pseg").Single();
        using var sidecar = await Sidecar.Start();
        var load = await sidecar.Post("/worlds/load-pseg", new {
            worldKey = Key, revision = 1, segmentDir = folder, worksets = new[] { 2, 1 },
            placementMatrix = new[] { 5, 0, 3, -1, 0, 0, 0, 1, 0, 0, 0, 1 }
        });
        Assert.That(load.GetProperty("triangles").GetInt32(), Is.EqualTo(1));
        double[][] cut = [[4.75, .2, 2], [4.75, .2, 4]];
        var hit = await sidecar.Sweep(Key, cut);
        var witness = hit.GetProperty("witnesses")[0];
        Assert.That(Status(hit), Is.EqualTo("HIT"));
        Assert.That(witness.GetProperty("uniqueId").GetString(), Is.EqualTo("proof-uid"));
        Assert.That(witness.GetProperty("closestPoint")[2].GetDouble(), Is.EqualTo(3).Within(1e-6));

        var other = await sidecar.Post("/worlds/load-pseg", new { worldKey = "different-worksets", revision = 1, segmentDir = folder, worksets = "1" });
        Assert.That(other.GetProperty("triangles").GetInt32(), Is.Zero);
        var bytes = File.ReadAllBytes(file);
        bytes[26] ^= 1; // In the record, past the header and before the signed directory.
        File.WriteAllBytes(file, bytes);
        var corrupt = await sidecar.Post("/worlds/load-pseg", new { worldKey = Key, revision = 2, segmentDir = folder, worksets = "1,2" }, HttpStatusCode.BadRequest);
        Assert.That(corrupt.GetProperty("detail").GetString(), Does.Contain("record checksum"));
        Assert.That(Status(await sidecar.Sweep(Key, cut)), Is.EqualTo("HIT"), "The rejected load must leave the old world available.");
    }

    [Test]
    public async Task CachedContainmentAndPairedPlenumIntervalsUseActualGeometry() {
        using var sidecar = await Sidecar.Start();
        await sidecar.Load(Key, this.Scene("plenum.psc1"));
        var splitDuct = Box(-1, -1, 3, 1, 1, 4).Concat(Box(-1, -1, 7, 1, 1, 8)).ToArray();
        await sidecar.Post("/worlds/delta", new {
            worldKey = Key, newRevision = 2, upsertedElements = new[] {
                new { elementId = 1, category = "Floors", triangles = Box(-3, -3, -1, 3, 3, 0) },
                new { elementId = 2, category = "Ceilings", triangles = Box(-3, -3, 5, 3, 3, 5.1) },
                new { elementId = 3, category = "Ducts", triangles = splitDuct }
            }
        });
        var probeRequest = new { worldKey = Key, points = new[] { new[] { .09, .13, 1 } }, maxDistanceFt = 7.5 };
        var sample = (await sidecar.Post("/query/probe", probeRequest)).GetProperty("points")[0];
        Assert.That(sample.GetProperty("floorZ").GetDouble(), Is.Zero);
        Assert.That(sample.GetProperty("ceilingSoffitZ").GetDouble(), Is.EqualTo(5));
        Assert.That(sample.GetProperty("lowestMepAboveCeilingZ").GetDouble(), Is.EqualTo(7));
        Assert.That(sample.GetProperty("plenumHeadroomFt").GetDouble(), Is.EqualTo(2));
        var contained = await sidecar.Sweep(Key, [[-.1, 0, 3.5], [.1, 0, 3.5]]);
        var witness = contained.GetProperty("witnesses")[0];
        Assert.That(witness.GetProperty("relation").GetString(), Is.EqualTo("INSIDE"));
        Assert.That(witness.GetProperty("distanceFt").GetDouble(), Is.EqualTo(-.36).Within(1e-6));

        await sidecar.Post("/worlds/delta", new {
            worldKey = Key, newRevision = 3, upsertedElements = new[] {
                new { elementId = 3, category = "Ducts", triangles = Box(-1, -1, 3, 1, 1, 12) }
            }
        });
        sample = (await sidecar.Post("/query/probe", probeRequest)).GetProperty("points")[0];
        Assert.That(sample.GetProperty("lowestMepAboveCeilingZ").GetDouble(), Is.EqualTo(5));
        Assert.That(sample.GetProperty("plenumHeadroomFt").GetDouble(), Is.Zero);
    }

    [Test]
    public async Task LruHonorsTheSixteenMiBBudgetAndDeletesWorlds() {
        var scene = this.Scene("filler.psc1", (41, Filler(105_000)));
        using var sidecar = await Sidecar.Start(16);
        var first = await sidecar.Load("first", scene);
        await sidecar.Load("second", scene);
        Assert.That((await sidecar.Health()).GetProperty("worlds").GetInt32(), Is.EqualTo(2));
        var rejected = await sidecar.Post("/worlds/load-psc1",
            new { worldKey = "first", revision = 2, path = scene, sha256 = new string('0', 64) }, HttpStatusCode.BadRequest);
        Assert.That(rejected.GetProperty("detail").GetString(), Does.Contain("PSC1 checksum mismatch"));
        await sidecar.Sweep("first", [[0, 0, 1], [1, 0, 1]]); // Make second the least recently used.
        await sidecar.Load("third", scene);
        var health = await sidecar.Health();
        Assert.That(health.GetProperty("worlds").GetInt32(), Is.EqualTo(2));
        Assert.That(health.GetProperty("maxBytes").GetInt64(), Is.EqualTo(16L << 20));
        Assert.That(health.GetProperty("residentBytes").GetInt64(), Is.LessThanOrEqualTo(16L << 20));
        await sidecar.Sweep("second", [[0, 0, 1], [1, 0, 1]], HttpStatusCode.NotFound);
        await sidecar.Sweep("first", [[0, 0, 1], [1, 0, 1]]);
        await sidecar.Delete("third");
        Assert.That((await sidecar.Health()).GetProperty("residentBytes").GetInt64(), Is.EqualTo(first.GetProperty("residentBytes").GetInt64()));
    }

    private string Scene(string name, params (int Id, double[][] Triangles)[] shapes) {
        var path = Path.Combine(this._fixtures, name);
        var first = 0;
        var rows = shapes.Select(shape => {
            var points = shape.Triangles.SelectMany(t => Enumerable.Range(0, 3).Select(i => t.AsSpan(i * 3, 3).ToArray())).ToArray();
            var bounds = new {
                minX = points.Min(p => p[0]), minY = points.Min(p => p[1]), minZ = points.Min(p => p[2]),
                maxX = points.Max(p => p[0]), maxY = points.Max(p => p[1]), maxZ = points.Max(p => p[2])
            };
            var count = shape.Triangles.Length * 3;
            var row = new { handle = new { elementId = shape.Id, category = "Generic Models" }, firstVertex = first,
                vertexCount = count, bounds, representation = "mesh" };
            first += count;
            return row;
        }).ToArray();
        var json = JsonSerializer.SerializeToUtf8Bytes(new {
            format = "space-scene-v6", elements = rows, triangles = first / 3, completeness = new { complete = true },
            bounds = new { minX = -10, minY = -10, minZ = -10, maxX = 2000, maxY = 1500, maxZ = 100 }
        });
        using var writer = new BinaryWriter(File.Create(path));
        writer.Write(0x31435350);
        writer.Write(json.Length);
        writer.Write(json);
        writer.Write(new byte[(4 - json.Length % 4) % 4]);
        foreach (var (_, triangles) in shapes)
            foreach (var t in triangles)
                foreach (var coordinate in t) writer.Write((float)coordinate);
        return path;
    }

    private static double[][] Filler(int count) => Enumerable.Range(0, count)
        .Select(i => new double[] { 1000 + i % 100, 1000 + i / 100, 0, 1000.8 + i % 100, 1000 + i / 100, 0,
            1000 + i % 100, 1000.8 + i / 100, 0 }).ToArray();

    private static double[][] Box(double minX, double minY, double minZ, double maxX, double maxY, double maxZ) {
        double[][] p = [
            [minX, minY, minZ], [maxX, minY, minZ], [maxX, maxY, minZ], [minX, maxY, minZ],
            [minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ]
        ];
        int[][] indices = [
            [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
            [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]
        ];
        return indices.Select(face => face.SelectMany(i => p[i]).ToArray()).ToArray();
    }

    private static double Median(double[] samples) {
        var sorted = samples.Order().ToArray();
        return (sorted[(sorted.Length - 1) / 2] + sorted[sorted.Length / 2]) * .5;
    }

    private static double P95(double[] samples) => samples.Order().ElementAt((int)Math.Ceiling(samples.Length * .95) - 1);
    private static string? Status(JsonElement result) => result.GetProperty("status").GetString();
    private static string Token(JsonElement result) => result.GetProperty("steerToken").GetString()!;

    private static void AssertVerified(JsonElement segments) {
        foreach (var leg in segments.EnumerateArray()) {
            Assert.That(leg.GetProperty("exactVerified").GetBoolean(), Is.True);
            Assert.That(leg.GetProperty("totalWitnesses").GetInt32(), Is.Zero);
        }
    }

    private static string FindRoot() {
        for (var current = new DirectoryInfo(AppContext.BaseDirectory); current is not null; current = current.Parent)
            if (File.Exists(Path.Combine(current.FullName, "product.payloads.json"))) return current.FullName;
        throw new DirectoryNotFoundException("Cannot find the Pe.Tools checkout from the test binary.");
    }

    private sealed class Sidecar(Process process, HttpClient client) : IDisposable {
        internal static async Task<Sidecar> Start(int maxMb = 768) {
            var dll = Path.Combine(Root, "dotnet", "Pe.Space.Engine", "bin", "Debug", "net8.0", "Pe.Space.Engine.dll");
            Assert.That(File.Exists(dll), Is.True, $"Build the sidecar first. Missing {dll}");
            var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet") {
                WorkingDirectory = Root, UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            foreach (var argument in new[] { dll, "--port", "0", "--max-mb", maxMb.ToString(System.Globalization.CultureInfo.InvariantCulture) })
                start.ArgumentList.Add(argument);
            var process = Process.Start(start)!;
            var claimed = false;
            try {
                var line = await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15));
                if (line is null) throw new AssertionException(await process.StandardError.ReadToEndAsync());
                using var ready = JsonDocument.Parse(line);
                Assert.That(ready.RootElement.GetProperty("ready").GetBoolean(), Is.True);
                Assert.That(ready.RootElement.GetProperty("pid").GetInt32(), Is.EqualTo(process.Id));
                var url = new Uri(ready.RootElement.GetProperty("url").GetString()!);
                Assert.That(url.Host, Is.EqualTo("127.0.0.1"));
                var sidecar = new Sidecar(process, new HttpClient { BaseAddress = url, Timeout = TimeSpan.FromSeconds(30) });
                claimed = true;
                return sidecar;
            } finally {
                if (!claimed) Stop(process);
            }
        }

        internal async Task<JsonElement> Health() {
            using var response = await client.GetAsync("/health");
            var json = await Decode(response, HttpStatusCode.OK);
            Assert.That(json.GetProperty("pid").GetInt32(), Is.EqualTo(process.Id));
            return json;
        }

        internal Task<JsonElement> Load(string key, string path) =>
            this.Post("/worlds/load-psc1", new { worldKey = key, revision = 1, path });

        internal Task<JsonElement> Sweep(string key, double[][] path, HttpStatusCode expected = HttpStatusCode.OK) =>
            this.Post("/query/sweep", new { worldKey = key, polyline = path, widthFt = .32, heightFt = .28, clearanceFt = .12 }, expected);

        internal Task<JsonElement> Solve(string key, double[] corridor, double[] from, double[] to, int maxOptions = 1) =>
            this.Post("/route/solve", new { worldKey = key, corridor, from, to, widthFt = .32, heightFt = .28, clearanceFt = .12, maxOptions });

        internal Task<JsonElement> Steer(string key, string token, double[] waypoint, HttpStatusCode expected = HttpStatusCode.OK) =>
            this.Post("/route/steer", new { worldKey = key, steerToken = token, waypoint }, expected);

        internal async Task Delete(string key) {
            using var response = await client.DeleteAsync($"/worlds/{key}");
            Assert.That(response.StatusCode, Is.EqualTo(HttpStatusCode.NoContent));
        }

        internal async Task<JsonElement> Post(string url, object body, HttpStatusCode expected = HttpStatusCode.OK) {
            using var response = await client.PostAsJsonAsync(url, body);
            return await Decode(response, expected);
        }

        private static async Task<JsonElement> Decode(HttpResponseMessage response, HttpStatusCode expected) {
            var body = await response.Content.ReadAsStringAsync();
            Assert.That(response.StatusCode, Is.EqualTo(expected), body);
            using var json = JsonDocument.Parse(body);
            return json.RootElement.Clone();
        }

        public void Dispose() {
            client.Dispose();
            Stop(process);
        }

        private static void Stop(Process process) {
            using (process) {
                if (!process.HasExited) process.Kill();
                process.WaitForExit(5000);
            }
        }
    }
}
