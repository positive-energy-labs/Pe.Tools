using System.Buffers.Binary;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using Lab.Engine;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Serialization;

// Lab engine: one process shape for Boundaries 2 and 3. Framing is Pe.Space.Runner's PESR v1 (12-byte header "PESR",
// u32 version, u32 json length; JSON; u32 chunk count; per chunk u32 64, sha256 hex, u32 length, bytes), so the IPC cost
// measured here is the real runner's wire shape. Modes: --serve (persistent), one-shot frame (default), --cli <fixture>
// (the edit-cycle probe: prints the compiled rule's FC-4 verdict), --plenum <out.bin>.
var sw = Stopwatch.StartNew();
var output = new JsonSerializerSettings {
    ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy() },
    Formatting = Formatting.None,
};
var input = JsonSerializer.Create(RevitDataJson.CreateSerializerSettings());
var cache = new Dictionary<string, object>();

if (args is ["--plenum", var outPath]) {
    var p = Space.Generate();
    var bytes = Space.Encode(p);
    File.WriteAllBytes(outPath, bytes);
    File.WriteAllText(Path.ChangeExtension(outPath, ".json"), JsonConvert.SerializeObject(new { tris = p.Tris, prims = p.Prims, queries = p.Queries, radius = p.Radius }));
    Console.WriteLine(JsonConvert.SerializeObject(new { triangles = p.TriCount, queries = p.QueryCount, bytes = bytes.Length }));
    return 0;
}
if (args is ["--cli", var fixture]) {
    var req = new JObject { ["op"] = "ducts", ["snapshot"] = JObject.Parse(File.ReadAllText(fixture)) };
    var res = (JObject)JToken.FromObject(Dispatch(req, new Dictionary<string, byte[]>()), JsonSerializer.Create(output))["body"]!;
    var ret = res["results"]![0]!["sides"]!.First(s => (string)s["name"]! == "return")!;
    Console.WriteLine($"autoJoinGapIn={res["results"]![0]!["autoJoinGapIn"]} return.end={ret["end"]!["kind"]} return.bounds={ret["bounds"]!.ToString(Formatting.None)}");
    return 0;
}
if (args is ["--loop", var loopFixture]) {
    // dotnet watch probe: re-evaluate every 50 ms and print whenever the verdict changes (const rule and method rule).
    var snap = JObject.Parse(File.ReadAllText(loopFixture));
    string? last = null;
    while (true) {
        var line = $"const={Rules.AutoJoinGapIn} live={Rules.LiveGap()}";
        if (line != last) { Console.WriteLine(line); last = line; }
        Thread.Sleep(50);
    }
}
using var stdin = Console.OpenStandardInput();
using var stdout = Console.OpenStandardOutput();
var serve = args.Contains("--serve");
while (ReadFrame(stdin, out var json, out var chunks)) {
    var reply = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(Dispatch(JObject.Parse(json), chunks), output));
    if (serve) WriteFrame(stdout, reply); else stdout.Write(reply);
    stdout.Flush();
    if (!serve) break;
}
return 0;

object Dispatch(JObject req, Dictionary<string, byte[]> chunks) {
    var t0 = sw.Elapsed.TotalMilliseconds;
    var op = (string)req["op"]!;
    object body = op switch {
        "ping" => new { pong = true, pid = Environment.ProcessId, uptimeMs = sw.Elapsed.TotalMilliseconds },
        "ducts" => Ducts(req),
        "measure" => Measure(req),
        "guard" => GuardOp(req),
        "space" => SpaceOp(req, chunks),
        "batch" => ((JArray)req["requests"]!).Select(r => Dispatch((JObject)r, chunks)).ToList(),
        _ => throw new InvalidOperationException($"unknown op {op}"),
    };
    return new { op, ms = sw.Elapsed.TotalMilliseconds - t0, body };
}

(List<DuctNode>, List<DuctSegment>, Dictionary<long, Kernel.El>) Parse(JObject req) {
    var key = (string?)req["snapshotKey"];
    if (key is not null && cache.TryGetValue("snap:" + key, out var hit)) return ((List<DuctNode>, List<DuctSegment>, Dictionary<long, Kernel.El>))hit;
    var snap = (JObject)req["snapshot"]!;
    var nodes = snap["nodes"]!.ToObject<List<DuctNode>>(input)!;
    var segments = snap["segments"]!.ToObject<List<DuctSegment>>(input)!;
    var parsed = (nodes, segments, Kernel.Elements(nodes, segments));
    if (key is not null) cache["snap:" + key] = parsed;
    return parsed;
}

// Real DuctHealth.Assess: the neighbourhood of every open end, measured from connector geometry.
Dictionary<string, IReadOnlyList<RawNear>> Near(List<DuctNode> nodes, List<DuctSegment> segments, double autoJoinGapIn, out List<string> healthAutoJoins) {
    var issues = DuctHealth.Assess(nodes, segments, new DuctHealthTolerances(Rules.CandidateBoxIn, autoJoinGapIn));
    healthAutoJoins = issues.Where(i => i.Near is not null)
        .SelectMany(i => i.Near!.Ports.Where(p => p.AutoJoin).Select(p => $"{i.ElementId}:{i.Connector}>{p.ElementId}:{p.Connector}")).ToList();
    return issues.Where(i => i.Kind == DuctIssueKind.OpenEnd && i.Near is not null && i.Connector is not null)
        .ToDictionary(i => Kernel.Key(i.ElementId, i.Connector!.Value),
            i => (IReadOnlyList<RawNear>)i.Near!.Ports.Select(p => new RawNear(p.ElementId, p.Connector, p.GapIn, p.FacingDot)).ToList());
}

// Boundary 2: C# owns classification (DuctHealth), walk, pressure, proposals and the guard.
object Ducts(JObject req) {
    var t = Stopwatch.StartNew();
    var (nodes, segments, byId) = Parse(req);
    var parseMs = t.Elapsed.TotalMilliseconds;
    var thresholds = req["thresholds"]?.ToObject<double[]>() ?? [Rules.AutoJoinGapIn];
    var unit = (long?)req["unitId"] ?? 6034271;
    var port = (int?)req["portIndex"] ?? 1;
    var results = new List<Kernel.Result>();
    var health = new List<object>();
    double assessMs = 0, kernelMs = 0;
    foreach (var gap in thresholds) {
        var a = Stopwatch.StartNew();
        var near = Near(nodes, segments, gap, out var autoJoins);
        assessMs += a.Elapsed.TotalMilliseconds;
        var k = Stopwatch.StartNew();
        var result = Kernel.Run(byId, near, unit, port, RuleSet.Compiled(gap));
        kernelMs += k.Elapsed.TotalMilliseconds;
        results.Add(result);
        var kernelJoins = result.Sides.SelectMany(s => s.AutoJoins.Select(j => $"{j.From}>{j.To}")).ToList();
        health.Add(new { autoJoinGapIn = gap, ductHealthAutoJoins = autoJoins, kernelAutoJoins = kernelJoins, agree = kernelJoins.All(autoJoins.Contains) });
    }
    // In Boundary 2 the guard reads the same compiled rule home as the classifier when the caller forks it.
    var guard = results.SelectMany(r => r.Sides.SelectMany(s =>
            s.AutoJoins.Select(j => (r.AutoJoinGapIn, j.From, j.To)).Concat(s.Proposals.Select(p => (r.AutoJoinGapIn, p.From, p.To)))))
        .Select(x => new { autoJoinGapIn = x.AutoJoinGapIn, shipped = Kernel.Guard(byId, x.From, x.To), singleHome = Kernel.Guard(byId, x.From, x.To, x.AutoJoinGapIn) })
        .ToList();
    return new {
        results, diff = results.Count >= 2 ? Kernel.Compare(results[0], results[1]) : null, health, guard,
        timing = new { parseMs, assessMs, kernelMs },
    };
}

// Boundary 3: C# measures raw physics (DuctHealth's distances and facing cosines) and nothing else.
object Measure(JObject req) {
    var (nodes, segments, _) = Parse(req);
    var near = Near(nodes, segments, 0, out _);
    return near.Select(kv => new { key = kv.Key, ports = kv.Value }).ToList();
}

object GuardOp(JObject req) {
    var (_, _, byId) = Parse(req);
    return ((JArray)req["pairs"]!).Select(p => Kernel.Guard(byId, (string)p["from"]!, (string)p["to"]!, (double?)p["healLimitIn"])).ToList();
}

object SpaceOp(JObject req, Dictionary<string, byte[]> chunks) {
    var key = (string?)req["cacheKey"];
    var t = Stopwatch.StartNew();
    Space.Plenum plenum;
    Space.Index index;
    double loadMs, buildMs;
    object? hit = null;
    var cached = key is not null && cache.TryGetValue("space:" + key, out hit);
    if (cached) {
        (plenum, index) = ((Space.Plenum, Space.Index))hit!;
        loadMs = 0; buildMs = 0;
    } else {
        byte[] bytes = req["chunk"] is { } sha ? chunks[(string)sha!] : File.ReadAllBytes((string)req["path"]!);
        plenum = Space.Decode(bytes);
        loadMs = t.Elapsed.TotalMilliseconds;
        index = Space.Build(plenum);
        buildMs = index.BuildMs;
        if (key is not null) cache["space:" + key] = (plenum, index);
    }
    var answer = Space.Query(index, plenum);
    return new {
        triangles = plenum.TriCount, queries = plenum.QueryCount, cached, loadMs, buildMs, queryMs = answer.QueryMs,
        examined = answer.Examined, hits = answer.Hits,
        digest = Digest(answer),
        prims = req["full"]?.Value<bool>() == true ? answer.Prim : null,
        distances = req["full"]?.Value<bool>() == true ? answer.Distance : null,
    };
}

static string Digest(Space.Answer a) {
    var sb = new StringBuilder();
    for (var i = 0; i < a.Prim.Length; i++) sb.Append(a.Prim[i]).Append(':').Append(a.Distance[i].ToString("F9")).Append(';');
    return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString()))).ToLowerInvariant()[..16];
}

static bool ReadFrame(Stream s, out string json, out Dictionary<string, byte[]> chunks) {
    json = ""; chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
    Span<byte> h = stackalloc byte[12];
    if (s.Read(h[..1]) == 0) return false;
    Exact(s, h[1..]);
    if (h[0] != 'P' || h[1] != 'E' || h[2] != 'S' || h[3] != 'R') throw new InvalidDataException("bad magic");
    var body = new byte[BinaryPrimitives.ReadUInt32LittleEndian(h[8..])];
    Exact(s, body);
    json = Encoding.UTF8.GetString(body);
    Span<byte> u = stackalloc byte[4];
    Exact(s, u);
    var count = BinaryPrimitives.ReadUInt32LittleEndian(u);
    Span<byte> sha = stackalloc byte[64];
    for (var i = 0; i < count; i++) {
        Exact(s, u);
        Exact(s, sha);
        var hex = Encoding.ASCII.GetString(sha);
        Exact(s, u);
        var bytes = new byte[BinaryPrimitives.ReadUInt32LittleEndian(u)];
        Exact(s, bytes);
        chunks[hex] = bytes;
    }
    return true;
}

static void Exact(Stream s, Span<byte> b) {
    for (var o = 0; o < b.Length;) {
        var n = s.Read(b[o..]);
        if (n == 0) throw new EndOfStreamException();
        o += n;
    }
}

static void WriteFrame(Stream s, byte[] json) {
    Span<byte> h = stackalloc byte[12];
    "PESR"u8.CopyTo(h);
    BinaryPrimitives.WriteUInt32LittleEndian(h[4..], 1);
    BinaryPrimitives.WriteUInt32LittleEndian(h[8..], (uint)json.Length);
    s.Write(h);
    s.Write(json);
    Span<byte> z = stackalloc byte[4];
    s.Write(z);
}
